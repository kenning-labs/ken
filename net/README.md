# ken-net: Ken on your tailnet

`ken-net` puts the Ken engine on your Mac on your own tailnet, so your other devices reach it. It embeds
Tailscale (`tsnet`), the way the Rex server does. You do not need the Tailscale app on the Mac. It works beside
another Tailscale on the same machine, for example the app of a company tailnet. Each machine logs in one time.
After that, clients need no token and no OAuth.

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
`~/.ken/config.yaml`). A host `*` or `0.0.0.0` means `127.0.0.1`. `--upstream http://127.0.0.1:9000` sets another
engine address. `--name` sets another node name (default `ken`).

For now, keep `ken-net serve` open in a terminal. A later version starts it with `ken service`.

## Use it

**A device with the Tailscale app, on the same tailnet** (a phone, a laptop): use
`https://ken.<tailnet>.ts.net/mcp` with no token. For example:

```
claude mcp add --transport http ken https://ken.<tailnet>.ts.net/mcp
```

**A machine with no Tailscale app of your tailnet** (for example a laptop on a company tailnet): run

```
ken-net connect
```

The first time, it writes a login link. Open it and log in with the account of your own tailnet. Then point
the program (or its `KEN_URL`) at `http://127.0.0.1:8765/mcp`, with no token. For example:

```
claude mcp add --transport http ken http://127.0.0.1:8765/mcp
```

When that machine runs its own engine on port 8765, use `ken-net connect --port 8766`. `--to` sets the node name of
`ken-net serve` (default `ken`).

**Status:** `ken-net status` writes, for each node on this machine, whether it runs, its name, its tailnet
address and the login.

## Who can call

- `ken-net serve` asks Tailscale who calls (`WhoIs`). It lets a call go on only from a device of the user who
  logged in the node. `--allow a@x,b@y` adds more logins.
- A tagged device and a caller that Tailscale does not know always get `403 forbidden`. A device of another user
  (for example a device shared from another tailnet) gets `403` too, unless its login is in `--allow`. Each
  refused call writes one line to the log, with the login and no headers.
- A call with no `Authorization` header gets the owner's token (`http.token`). A call with its own token (an
  agent token from `ken token add`) keeps it, so that agent keeps only its own rights.
- Both commands refuse a call from a web page on another site. `ken-net connect` also refuses a `Host` that is
  not `127.0.0.1`, `localhost` or `[::1]`, so a web page cannot reach it by a DNS trick.

## Security, in plain words

- Each program on each of your devices on this tailnet can reach your whole Ken with your owner rights. This is
  also true for each program on a machine that runs `ken-net connect`. To limit a program, give it its own
  agent token.
- Tailscale access controls can limit which devices reach the node `ken`: admin console, **Access controls**.
- The node key is in `$KEN_HOME/tsnet` (`tsnet-client` for `ken-net connect`), in a folder only you can read.
  Keep it private. To log a node out, remove the device in the admin console, then delete its folder.
- The HTTPS certificate puts the name `ken.<tailnet>.ts.net` in the public certificate logs. The name is public.
  The node stays closed to the internet.
- The traffic between your devices is end-to-end encrypted. The embedded Tailscale sends its own diagnostic logs
  to Tailscale, as the Tailscale app does. Your Ken data does not go in them.
- Cloud apps (claude.ai, ChatGPT) run on their own servers, not on your tailnet, so they cannot reach this Ken.
  Tailscale Funnel (a public address) is not in this version.
