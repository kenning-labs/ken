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
machine. Over SSH, use a token instead:

```
KEN_URL=https://api.kenninglabs.com/mcp KEN_TOKEN=<a token from Settings> ken-tui
```

`KEN_URL` and `KEN_TOKEN` also point the app at a local engine (`ken-mcp --http`).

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

No test uses a model or Ken Cloud. `it.sh` makes a test Keychain item and deletes it at the end.
