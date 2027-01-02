// Command ken-net puts a local Ken engine on the owner's tailnet, the way the Rex server does: it
// embeds Tailscale (tsnet), so it needs no Tailscale app and works beside another Tailscale on the
// same machine. See README.md.
//
//	ken-net serve     on the Mac that runs the engine: https://<name>.<tailnet>.ts.net goes to the engine
//	ken-net connect   on a machine with no Tailscale app: http://127.0.0.1:<port> goes to ken-net serve
//	ken-net status    the node name, the tailnet address, and whether the node is logged in
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"gopkg.in/yaml.v3"
	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

const usage = `usage:
  ken-net serve   [--name ken] [--upstream http://127.0.0.1:8765] [--allow a@x,b@y]
  ken-net connect [--name ken-<host>] [--to ken] [--port 8765]
  ken-net status`

// stateFile is in each node's state folder. ken-net holds a lock on it while it runs (one process
// per node state: two processes with one node key would fight), and writes the node's state in it.
const stateFile = "ken-net.status"

func main() {
	log.SetFlags(log.LstdFlags | log.Lmsgprefix)
	log.SetPrefix("ken-net: ")
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "serve":
		err = serve(os.Args[2:])
	case "connect":
		err = connect(os.Args[2:])
	case "status":
		err = status()
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil && !errors.Is(err, context.Canceled) { // Ctrl-C while it waits for the login: no error
		log.Fatal(err)
	}
}

func kenHome() string {
	if h := os.Getenv("KEN_HOME"); h != "" {
		return h
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".ken")
}

// readConfig gives the engine's address and the owner's token (http.token) from the engine's
// config.yaml. The token must be there: an engine with no token takes every call from this machine,
// so every call from ken-net, as the owner's.
func readConfig(path string) (upstream, token string, err error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "", "", fmt.Errorf("no Ken config at %s. Set KEN_HOME to the Ken home folder (default ~/.ken)", path)
	}
	if err != nil {
		return "", "", err
	}
	var c struct {
		HTTP struct{ Host, Port, Token string } `yaml:"http"`
	}
	if err := yaml.Unmarshal(b, &c); err != nil {
		return "", "", fmt.Errorf("%s: %w", path, err)
	}
	host, port := c.HTTP.Host, c.HTTP.Port
	if host == "" || host == "*" || host == "0.0.0.0" { // every interface: this machine is 127.0.0.1
		host = "127.0.0.1"
	}
	if port == "" {
		port = "8765"
	}
	if c.HTTP.Token == "" {
		return "", "", fmt.Errorf("no http.token in %s. Set it: with no token, the engine takes each call from ken-net as the owner's", path)
	}
	return "http://" + net.JoinHostPort(host, port), c.HTTP.Token, nil
}

// consentPath is the engine's consent page, its one route that asks who the owner is (owner_here
// in engine/src/ken/oauth.py): a call with the owner's token, or a call from the engine's own machine.
// Each call from ken-net comes from that machine, so ken-net itself lets only the owner in there.
const consentPath = "/connect"

// gate lets a request go to the engine only when the caller on the tailnet is the owner of this
// node, or a login in allow. Each call keeps its own Authorization header (an app's OAuth token, an
// agent's token): an app with none gets the engine's 401, and signs in as the agent it acts as. A
// login in allow reaches only /mcp, with the agent token that the owner made for it. Only the
// consent page gets the owner's token, and only the owner reaches it.
type gate struct {
	whois func(ctx context.Context, remoteAddr string) (*apitype.WhoIsResponse, error)
	owner tailcfg.UserID
	allow map[string]bool
	token string
	proxy http.Handler
}

func (g *gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// a control character: the engine's router reads /connect\n as /connect, so no path check here holds
	if strings.ContainsFunc(r.URL.Path+r.URL.RawPath, func(c rune) bool { return c < 0x20 || c == 0x7f }) {
		http.Error(w, "bad request: a control character in the path", http.StatusBadRequest)
		return
	}
	who, owner, ok := g.caller(r)
	switch {
	case !ok:
	case otherPage(r):
		who, ok = who+" (from another web page)", false
	case !owner && r.URL.Path != "/mcp": // decoded, as the engine matches it
		who, ok = who+" (a login in --allow reaches only /mcp)", false
	}
	if !ok { // only the first segment: the route, not the ids or names after it
		log.Printf("denied %s %q from %s", r.Method, "/"+strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)[0], who)
		http.Error(w, "forbidden: this Ken answers only its owner's devices; a login in ken-net serve --allow reaches only /mcp", http.StatusForbidden)
		return
	}
	if r.URL.Path == consentPath {
		r.Header.Set("Authorization", "Bearer "+g.token)
	}
	g.proxy.ServeHTTP(w, r)
}

// otherPage is true for a request from a web page of another site or port (CSRF). A browser sends
// same-origin for the page's own form, and none for an address that an app opens; a program sends no header.
func otherPage(r *http.Request) bool {
	s := r.Header.Get("Sec-Fetch-Site")
	return s != "" && s != "same-origin" && s != "none"
}

func (g *gate) caller(r *http.Request) (who string, owner, ok bool) {
	res, err := g.whois(r.Context(), r.RemoteAddr)
	switch {
	case err != nil:
		return "an unknown caller (" + err.Error() + ")", false, false
	case res.Node == nil || res.UserProfile == nil:
		return "an unknown caller", false, false
	case res.Node.IsTagged():
		return "the tagged node " + res.Node.ComputedName, false, false
	}
	login := res.UserProfile.LoginName
	owner = res.UserProfile.ID == g.owner
	return login, owner, owner || g.allow[login]
}

// proxyTo sends each request to target with the target's Host. FlushInterval -1: MCP streamable
// HTTP streams, so each write goes on at once.
func proxyTo(target *url.URL, tr http.RoundTripper) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite:       func(p *httputil.ProxyRequest) { p.SetURL(target) },
		FlushInterval: -1,
		Transport:     tr,
	}
}

// loopbackOnly refuses what a web page in a browser on this machine could send: a request from a
// page of another site, and a Host that is not a loopback name with a port (DNS rebinding). The engine
// makes the same two checks when it has no token.
func loopbackOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.Host)
		if otherPage(r) || (host != "127.0.0.1" && host != "localhost" && host != "::1") {
			http.Error(w, "forbidden: use http://127.0.0.1 from a program on this machine, not a web page", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func serve(args []string) error {
	fl := flag.NewFlagSet("serve", flag.ExitOnError)
	name := fl.String("name", "ken", "the node name on the tailnet")
	upstream := fl.String("upstream", "", "the engine's address (default: http.host and http.port of config.yaml)")
	allowFlag := fl.String("allow", "", "more logins that may call, comma-separated (a@x,b@y)")
	fl.Parse(args)

	home := kenHome()
	up, token, err := readConfig(filepath.Join(home, "config.yaml"))
	if err != nil {
		return err
	}
	if *upstream != "" {
		up = *upstream
	}
	target, err := url.Parse(up)
	if err != nil || target.Host == "" {
		return fmt.Errorf("--upstream %q is not an address like http://127.0.0.1:8765", up)
	}
	if err := checkGate(target); err != nil {
		return err
	}
	allow := map[string]bool{}
	for _, a := range strings.Split(*allowFlag, ",") {
		if a = strings.TrimSpace(a); a != "" {
			allow[a] = true
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ts, lc, st, state, err := startNode(ctx, filepath.Join(home, "tsnet"), *name)
	if err != nil {
		return err
	}
	defer ts.Close()
	if len(st.CertDomains) == 0 {
		return errors.New("HTTPS is off in this tailnet. In the Tailscale admin console, open DNS and turn on HTTPS Certificates. Then start ken-net serve again")
	}
	domain := st.CertDomains[0]
	log.Printf("getting the HTTPS certificate for %s (the first time can take a minute)", domain)
	if _, _, err := lc.CertPair(ctx, domain); err != nil {
		return fmt.Errorf("no HTTPS certificate for %s: %v. Make sure that MagicDNS and HTTPS Certificates are on (Tailscale admin console, DNS page)", domain, err)
	}
	ln, err := ts.ListenTLS("tcp", ":443")
	if err != nil {
		return err
	}
	who := st.User[st.Self.UserID].LoginName
	if *allowFlag != "" {
		who += ", " + *allowFlag
	}
	state(nodeText(st) + "url: https://" + domain + "/mcp\n")
	log.Printf("https://%s/mcp goes to %s, for the devices of %s", domain, up, who)
	g := &gate{whois: lc.WhoIs, owner: st.Self.UserID, allow: allow, token: token, proxy: proxyTo(target, nil)}
	return serveUntil(ctx, ln, g)
}

// checkGate asks the engine for an owner route with no token. It must answer 401: an engine with no
// token takes each call from ken-net as the owner's, so each login in --allow would be the owner.
func checkGate(target *url.URL) error {
	res, err := (&http.Client{Timeout: 10 * time.Second}).Get(target.JoinPath("threads").String())
	if err != nil {
		return fmt.Errorf("the engine at %s does not answer (%v). Start it first", target, err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		return fmt.Errorf("the engine at %s answers GET /threads with no token (%s, not 401 Unauthorized): it has no token, so it would take each call from ken-net as the owner's. Set http.token and restart the engine", target, res.Status)
	}
	return nil
}

func connect(args []string) error {
	host, _ := os.Hostname()
	fl := flag.NewFlagSet("connect", flag.ExitOnError)
	name := fl.String("name", "ken-"+strings.ToLower(strings.Split(host, ".")[0]), "the node name of this machine on the tailnet")
	to := fl.String("to", "ken", "the node name of ken-net serve")
	port := fl.Int("port", 8765, "the local port")
	fl.Parse(args)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ts, _, st, state, err := startNode(ctx, filepath.Join(kenHome(), "tsnet-client"), *name)
	if err != nil {
		return err
	}
	defer ts.Close()
	target := &url.URL{Scheme: "https", Host: *to + "." + st.CurrentTailnet.MagicDNSSuffix}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		return err
	}
	local := fmt.Sprintf("http://127.0.0.1:%d/mcp", *port)
	state(nodeText(st) + "local address: " + local + "\n")
	log.Printf("use %s: it goes to %s/mcp", local, target)
	return serveUntil(ctx, ln, loopbackOnly(proxyTo(target, ts.HTTPClient().Transport)))
}

func serveUntil(ctx context.Context, ln net.Listener, h http.Handler) error {
	go func() { <-ctx.Done(); ln.Close() }()
	err := (&http.Server{Handler: h, ReadHeaderTimeout: 30 * time.Second}).Serve(ln) // no body timeout: MCP streams
	if ctx.Err() != nil {
		return nil
	}
	return err
}

// startNode brings the node in dir up: with its stored login, or with a login link the first time.
// The function it gives back writes the node's state for `ken-net status`.
func startNode(ctx context.Context, dir, name string) (*tsnet.Server, *local.Client, *ipnstate.Status, func(string), error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, nil, nil, nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil { // the node key is in this folder
		return nil, nil, nil, nil, err
	}
	f, err := lockState(dir)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	state := func(text string) { f.Truncate(0); f.WriteAt([]byte(text), 0) }
	state("starting\n")
	last := ""
	ts := &tsnet.Server{Dir: dir, Hostname: name, UserLogf: func(format string, a ...any) {
		// ponytail: only the login link; tsnet's other user lines are for debugging. Add --verbose when needed.
		msg := fmt.Sprintf(format, a...)
		if i := strings.Index(msg, "https://"); i >= 0 && strings.Contains(msg, "go to:") && msg[i:] != last {
			last = msg[i:]
			log.Printf("to add %q to your tailnet, open this link and log in:\n\n    %s\n", name, last)
			state("not logged in: open " + last + "\n")
		}
	}}
	log.Printf("starting the node %q (state in %s)", name, dir)
	st, err := ts.Up(ctx)
	if err == nil && (st.CurrentTailnet == nil || !st.CurrentTailnet.MagicDNSEnabled) {
		err = errors.New("MagicDNS is off in this tailnet. In the Tailscale admin console, open DNS and turn on MagicDNS")
	}
	if err != nil {
		ts.Close()
		return nil, nil, nil, nil, err
	}
	lc, _ := ts.LocalClient()
	return ts, lc, st, state, nil
}

func nodeText(st *ipnstate.Status) string {
	ips := make([]string, len(st.TailscaleIPs))
	for i, ip := range st.TailscaleIPs {
		ips[i] = ip.String()
	}
	return fmt.Sprintf("logged in as: %s\nnode: %s\naddress: %s\n",
		st.User[st.Self.UserID].LoginName, strings.TrimSuffix(st.Self.DNSName, "."), strings.Join(ips, ", "))
}

// lockState opens the state file of the node in dir and locks it. The OS drops the lock when the
// process ends, crash included.
func lockState(dir string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(dir, stateFile), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("another ken-net runs with %s. Stop it first", dir)
	}
	return f, nil
}

func running(dir string) bool {
	f, err := os.Open(filepath.Join(dir, stateFile))
	if err != nil {
		return false
	}
	defer f.Close()
	return syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB) != nil
}

func status() error {
	for _, n := range []struct{ dir, cmd string }{{"tsnet", "serve"}, {"tsnet-client", "connect"}} {
		dir := filepath.Join(kenHome(), n.dir)
		b, err := os.ReadFile(filepath.Join(dir, stateFile))
		if errors.Is(err, fs.ErrNotExist) {
			fmt.Printf("ken-net %s: no node yet (%s)\n", n.cmd, dir)
			continue
		}
		if err != nil {
			return err
		}
		head := "running"
		if !running(dir) {
			head = "not running. At its last run:"
		}
		fmt.Printf("ken-net %s: %s\n    %s\n", n.cmd, head,
			strings.ReplaceAll(strings.TrimSpace(string(b)), "\n", "\n    "))
	}
	return nil
}
