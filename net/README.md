# ken-net: Ken on your tailnet

`ken-net` puts the Ken engine on your Mac on your own tailnet, so your other devices reach it. It embeds
Tailscale (`tsnet`), the way the Rex server does. You do not need the Tailscale app on the Mac. It works beside
another Tailscale on the same machine, for example the app of a company tailnet. Each machine logs in one time.
`ken-net` adds no token: each app signs in to Ken one time, as one agent or as you.

```
device on your tailnet ──HTTPS──▶ ken-net serve (node "ken") ──▶ engine on 127.0.0.1:8765
laptop with no Tailscale app: program ──▶ ken-net connect (127.0.0.1:8765) ──tailnet──▶ ken-net serve
```

It runs on macOS and Linux. The Tailscale free Personal plan covers it.

## Build

Install Go (`brew install go`). Then:

```
cd net
go build -o ~/.local/bin/ken-net .
```

Or put the binary in another folder on your PATH.

## Set it up one time, on the Mac that runs the engine

1. Open the Tailscale admin console of your own tailnet: <https://login.tailscale.com/admin/dns>.
2. On the DNS page, make sure that MagicDNS is on. If it is off, click **Enable MagicDNS**.
3. On the same page, under **HTTPS Certificates**, click **Enable HTTPS**.
4. Make sure that the engine runs (`ken-mcp --http`, on `127.0.0.1:8765`).
5. Run `ken-net serve`. The first time, it writes a login link. Open the link and log in with the account of your
   own tailnet. Later runs use the stored login.
6. Wait for the line `https://ken.<tailnet>.ts.net/mcp goes to http://127.0.0.1:8765`. The first HTTPS
   certificate can take a minute.

`ken-net serve` reads `http.host`, `http.port` and `http.token` from `$KEN_HOME/config.yaml` (default
`~/.ken/config.yaml`). It does not start without `http.token` (`ken init` writes one), and it does not start
when the engine answers a call with no token (it must answer `401`). A host `*` or `0.0.0.0` means `127.0.0.1`. `--upstream http://127.0.0.1:9000` sets another
engine address. `--name` sets another node name (default `ken`).

To keep `ken-net serve` running, now and at every login, run `ken service install` on this Mac. `ken-net` must
be on your PATH. On another machine, `ken service install --connect` keeps `ken-net connect` running. Each
writes the login link the first time. The log is `$KEN_HOME/logs/net.log`.

## Use it

**On another machine** (a laptop): run

```
ken-net connect
```

The first time, it writes a login link. Open it and log in with the account of your own tailnet. Then add the
app with the local address, and sign in. For example, Claude Code:

```
claude mcp add --transport http ken "http://127.0.0.1:8765/mcp?agent=<name>"
```

Then run `/mcp` and pick Authenticate. The browser opens the consent page of your Ken one time. Pick who the app
acts as: an agent for another app, or **You** for your own terminal app (`KEN_URL=http://127.0.0.1:8765/mcp ken-tui`).

The sign-in goes to the engine's `http.url` (default `http://127.0.0.1:8765`), so keep `ken-net connect` on port
8765. On another port (`--port 8766`, when that machine runs its own engine), the sign-in goes to the wrong engine:
use an agent token from `ken token add` there. `--to` sets the node name of `ken-net serve` (default `ken`).

**A device with the Tailscale app, on the same tailnet:** run `ken-net connect` there too. Or use
`https://ken.<tailnet>.ts.net/mcp` with an agent token in the `Authorization` header: the sign-in does not work
at that address.

**Status:** `ken-net status` writes, for each node on this machine, whether it runs, its name, its tailnet
address and the login.

## Who can call

- `ken-net serve` asks Tailscale who calls (`WhoIs`). It lets a call go on only from a device of the user who
  logged in the node. `--allow a@x,b@y` adds more logins.
- A tagged device and a caller that Tailscale does not know always get `403 forbidden`. A device of another user
  (for example a device shared from another tailnet) gets `403` too, unless its login is in `--allow`. Each
  refused call writes one line to the log, with the login and no headers.
- `ken-net serve` adds no token. Each call keeps its own `Authorization` header (the app's sign-in or an agent
  token). A call with none gets `401` from the engine, and the app signs in.
- The consent page (`/connect`) answers only the devices of the node's owner. There `ken-net serve` puts the
  owner's token (`http.token`) in place of any `Authorization` header, so the engine knows the owner. Any other
  caller gets `403` from `ken-net serve`, and the call does not reach the engine.
- A login in `--allow` reaches only `/mcp`, with an agent token that you make for it (`ken token add`). Each
  other path gives it `403`, the consent page too.
- Both commands refuse a call from a web page of another site or another port (a `Sec-Fetch-Site` header that is
  not `same-origin` or `none`). `ken-net connect` also refuses a `Host` that is not `127.0.0.1`, `localhost` or
  `[::1]` with a port, so a web page cannot reach it by a DNS trick. `ken-net serve` refuses a path with a control
  character (`400`).

## Security, in plain words

- The sign-in names the agent for each app that you connect. It is not a wall against a hostile program on your
  own devices: any program (or another OS user) there can open the consent page and approve itself as You, as
  any program on the Mac that runs Ken can. Run `ken-net connect` only on a machine that you trust.
- Tailscale access controls can limit which devices reach the node `ken`: admin console, **Access controls**.
- The node key is in `$KEN_HOME/tsnet` (`tsnet-client` for `ken-net connect`), in a folder only you can read.
  Keep it private. To log a node out, remove the device in the admin console, then delete its folder.
- The HTTPS certificate puts the name `ken.<tailnet>.ts.net` in the public certificate logs. The name is public.
  The node stays closed to the internet.
- The traffic between your devices is end-to-end encrypted. The embedded Tailscale sends its own diagnostic logs
  to Tailscale, as the Tailscale app does. Your Ken data does not go in them.
- Cloud apps (claude.ai, ChatGPT) run on their own servers, not on your tailnet, so they cannot reach this Ken.
  Tailscale Funnel (a public address) is not in this version.
