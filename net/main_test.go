package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

const owner tailcfg.UserID = 1

func caller(id tailcfg.UserID, login string, tags ...string) func(context.Context, string) (*apitype.WhoIsResponse, error) {
	return func(context.Context, string) (*apitype.WhoIsResponse, error) {
		return &apitype.WhoIsResponse{
			Node:        &tailcfg.Node{ComputedName: "laptop", Tags: tags},
			UserProfile: &tailcfg.UserProfile{ID: id, LoginName: login},
		}, nil
	}
}

func TestGate(t *testing.T) {
	var gotAuth, gotHost string
	calls := 0
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		gotAuth, gotHost = r.Header.Get("Authorization"), r.Host
	}))
	defer engine.Close()
	target, _ := url.Parse(engine.URL)

	cases := []struct {
		name     string
		whois    func(context.Context, string) (*apitype.WhoIsResponse, error)
		header   http.Header
		want     int
		wantAuth string
	}{
		{"owner gets the owner token", caller(owner, "sasha@x"), nil, 200, "Bearer test-token"},
		{"an agent keeps its own token", caller(owner, "sasha@x"), http.Header{"Authorization": {"Bearer agent-token"}}, 200, "Bearer agent-token"},
		{"another user", caller(2, "eve@x"), nil, 403, ""},
		{"a login in --allow", caller(3, "artem@x"), nil, 200, "Bearer test-token"},
		{"a tagged node", caller(owner, "tagged-devices", "tag:server"), nil, 403, ""},
		{"whois fails", func(context.Context, string) (*apitype.WhoIsResponse, error) { return nil, errors.New("no peer") }, nil, 403, ""},
		{"a page on another site", caller(owner, "sasha@x"), http.Header{"Sec-Fetch-Site": {"cross-site"}}, 403, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			calls, gotAuth, gotHost = 0, "", ""
			g := &gate{whois: c.whois, owner: owner, allow: map[string]bool{"artem@x": true}, token: "test-token", proxy: proxyTo(target, nil)}
			r := httptest.NewRequest("POST", "https://ken.tail.ts.net/mcp", strings.NewReader("{}"))
			for k, v := range c.header {
				r.Header[k] = v
			}
			w := httptest.NewRecorder()
			g.ServeHTTP(w, r)
			if w.Code != c.want {
				t.Fatalf("status %d, want %d", w.Code, c.want)
			}
			if c.want == 403 {
				if calls != 0 {
					t.Fatal("a denied request reached the engine")
				}
				return
			}
			if gotAuth != c.wantAuth {
				t.Errorf("the engine saw Authorization %q, want %q", gotAuth, c.wantAuth)
			}
			if gotHost != target.Host {
				t.Errorf("the engine saw Host %q, want %q", gotHost, target.Host)
			}
		})
	}
}

// The engine sends a first chunk, then waits. The client must read that chunk before the end.
// The response has a Content-Length, so only FlushInterval -1 makes the proxy send it at once.
func TestStreamIsFlushed(t *testing.T) {
	release := make(chan struct{})
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "13")
		io.WriteString(w, "first\n")
		w.(http.Flusher).Flush()
		<-release
		io.WriteString(w, "second\n")
	}))
	defer engine.Close()
	target, _ := url.Parse(engine.URL)
	g := &gate{whois: caller(owner, "sasha@x"), owner: owner, proxy: proxyTo(target, nil)}
	front := httptest.NewServer(g)
	defer front.Close()
	defer close(release) // first: the servers close only after the engine's handler ends

	line := make(chan string, 1)
	go func() { // with no flush, even the response headers wait for the end
		res, err := http.Get(front.URL + "/mcp")
		if err != nil {
			line <- err.Error()
			return
		}
		defer res.Body.Close()
		l, _ := bufio.NewReader(res.Body).ReadString('\n')
		line <- l
	}()
	select {
	case l := <-line:
		if l != "first\n" {
			t.Fatalf("first chunk %q", l)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the first chunk did not arrive before the end of the response")
	}
}

func TestLoopbackOnly(t *testing.T) {
	h := loopbackOnly(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	for _, c := range []struct {
		host, site string
		want       int
	}{
		{"127.0.0.1:9911", "", 200},
		{"localhost:9911", "", 200},
		{"[::1]:9911", "", 200},
		{"evil.example:9911", "", 403},
		{"127.0.0.1:9911", "cross-site", 403},
	} {
		r := httptest.NewRequest("POST", "/mcp", nil)
		r.Host = c.host
		if c.site != "" {
			r.Header.Set("Sec-Fetch-Site", c.site)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != c.want {
			t.Errorf("Host %s, Sec-Fetch-Site %q: status %d, want %d", c.host, c.site, w.Code, c.want)
		}
	}
}

func TestReadConfig(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	for _, c := range []struct{ yaml, up, token string }{
		{"http:\n  host: localhost\n  port: 9911\n  token: abc\n", "http://localhost:9911", "abc"},
		{"http:\n  host: '*'\n  port: '9911'\n", "http://127.0.0.1:9911", ""},
		{"http:\n  host: 0.0.0.0\n", "http://127.0.0.1:8765", ""},
		{"llm:\n  provider: x\n", "http://127.0.0.1:8765", ""},
	} {
		os.WriteFile(path, []byte(c.yaml), 0o600)
		up, token, err := readConfig(path)
		if err != nil || up != c.up || token != c.token {
			t.Errorf("%q: got %q %q %v, want %q %q", c.yaml, up, token, err, c.up, c.token)
		}
	}
	_, _, err := readConfig(filepath.Join(dir, "missing.yaml"))
	if err == nil || !strings.Contains(err.Error(), "missing.yaml") || !strings.Contains(err.Error(), "KEN_HOME") {
		t.Errorf("a missing file: %v", err)
	}
}

func TestLockState(t *testing.T) {
	dir := t.TempDir()
	if running(dir) {
		t.Fatal("running with no state file")
	}
	f, err := lockState(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !running(dir) {
		t.Error("not running while the lock is held")
	}
	if _, err := lockState(dir); err == nil {
		t.Error("a second ken-net got the same node state")
	}
	f.Close()
	if running(dir) {
		t.Error("running after the lock was dropped")
	}
}
