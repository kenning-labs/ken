# Ken in the terminal

The console and the chat of Ken in one terminal window. The app is a client of Ken's MCP server: it reads your
cards, commitments and the changes of your agents, and it sends your answers. It has no data of its own.

## Build

Install [Bun](https://bun.sh) 1.3 or later. Then:

```
cd tui
bun install --frozen-lockfile
bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui
```

Put the binary in a folder on your PATH, or next to the `ken` package (`engine/src/ken/ken-tui`). Then a bare `ken`
in a terminal opens the app. With no terminal (a script, a service), a bare `ken` still runs the engine.

## Run

```
ken-tui
```

Or, with no build: `bun tui/ken.tsx`.

| Key | Console | Chat |
|---|---|---|
| `j` `k`, arrows | move | |
| `y` `n` | answer the card | answer Ken's question |
| `d` | talk to Ken about the card | |
| `x` | mark the commitment done | |
| `z` | undo, for 5 seconds | |
| `enter` | details | send |
| `tab` | chat | console |
| `?` | all keys | |
| `q`, `ctrl+c` | quit | quit (`ctrl+c`) |

The app sends an answer or a "done" 5 seconds after the key, so `z` can stop it. On quit, it sends what still waits.

## Sign in

The first run opens your browser on Ken Cloud. Click **Approve**. The app gets its tokens through OAuth (PKCE and a
redirect to `127.0.0.1` on this Mac) and keeps them in the macOS Keychain, item `ken-tui`. It refreshes them itself.
To sign out, remove "Ken terminal" in Settings of the Ken app, or delete the Keychain item.

The sign-in needs a browser on the same machine. When no browser opens, the app shows the link: open it on this
machine. Sign in one time at the machine's own screen: later runs over SSH use the token in the Keychain (the
Keychain must be unlocked). Or use a token from Settings. The shared address `https://api.kenninglabs.com/mcp`
takes only the sign-in, so use your private MCP address, the one that Settings shows (`.../u/<your id>/mcp`).
`read -rs` keeps the token out of your shell history:

```
read -rs KEN_TOKEN; export KEN_TOKEN KEN_URL='<your MCP address from Settings>'
ken-tui
```

`KEN_URL` and `KEN_TOKEN` also point the app at a local engine (`ken-mcp --http`).

## One call from a script

```
ken-tui call tasks
ken-tui call tell '{"text": "Mira reviewed the layout.", "source": "a script"}'
```

`ken-tui call <tool> '<json args>'` makes one MCP call with the stored sign-in (or `KEN_URL` + `KEN_TOKEN`) and
prints the JSON result. It shows no screen and never signs in: when nobody signed in, it writes "Run ken-tui and
sign in first" and exits 1. Any other failure is also one line on stderr and exit 1. It never prints a token. The
Claude Code hooks (`ken hook install`) send their reports to Ken Cloud this way.

The refresh token rotates, and the open app and a `ken-tui call` share it. So one refresh runs at a time, under a
lock in the Ken home (`~/.ken/ken-tui-<host>.lock`, or under `KEN_HOME`). Before a refresh, the process reads the
Keychain item again: when another process has stored newer tokens, it uses them and does not refresh. A refresh
that fails does not delete the stored sign-in.

## The chat

Ken Cloud's Ask (the chat of the web app) is not open to an OAuth token. So a question ("when is…", "who is…") is
answered from `find` and `who_is`, with no model. Other text goes to `tell`: Ken's reader takes it in, and a change
that needs your yes comes back as a card in the chat.

## Test

```
tui/check.sh              # the frame tests: each state at 90×30, 120×32 and 60×32 against frames/
tui/check.sh --update     # store the frames again; read the diff before a commit
bun tui/frame.tsx 90 30 j j enter     # one frame, after these keys (see frame.tsx for the keys and the states)
PYTHON=engine/.venv/bin/python tui/it.sh   # a local engine on a temp database, then the OAuth sign-in against a fake gateway
```

`it.sh` also runs `ken-tui call` from two processes at once after the access token ends: one refresh, and one valid
sign-in in the Keychain item.

No test uses a model or Ken Cloud. `it.sh` makes a test Keychain item and deletes it at the end.
