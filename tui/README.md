# Ken in the terminal

The console and the chat of Ken in one terminal window. The app is a client of Ken's MCP server: it reads your
cards, commitments and the changes of your agents, and it sends your answers. It has no data of its own. By default
it uses the Ken on this machine (`ken init`, then `ken service install`). On another machine, run `ken-net connect`
first: the app then signs in to Ken through it.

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
| `d` | talk to Ken about the card or the commitment | |
| `x` | mark the commitment done | |
| `⌫` (Backspace or Delete) | drop the commitment | |
| `z` | undo, for 5 seconds | |
| `enter` | | send |
| `esc` | | stop Ken while it answers |
| `tab` | chat | console |
| `?` | all keys | |
| `q`, `ctrl+c` | quit | quit (`ctrl+c`) |

The details of the selected row are always in one place: the right column when the window has 88 columns or more,
else a block at the bottom. One footer line shows the keys of that row, then `tab` and `?`. A card is one row: the
question, then who asks and when. Lately shows only what your agents and Ken wrote today with no card, and it is
hidden when there is none. Each agent keeps one of five colours: the first time the app sees an agent, it takes the
next colour and keeps it in `tui.json` in the Ken home.

`x` marks a commitment done at once, unless the answer can change something: another person or an agent owns it,
an agent added it, or it has a deadline. Then one line asks "What came of it?" and says why. `enter` with no text
skips it. A note goes to Ken as a report on that commitment (`tell` with its `task_id`), so Ken can add the next
step or move a date. `⌫` always asks "Why?", and Ken keeps the reason with the commitment (`discard_task`).

The app sends an answer, a "done" or a "drop" 5 seconds after the key, so `z` can stop it. On quit, it sends what
still waits.

## Where the app finds Ken

The app looks in this order, and uses the first that it finds:

1. `KEN_URL` or `KEN_TOKEN` in the environment (below).
2. The Ken on this machine: the `http` section of `config.yaml` in the Ken home (`KEN_HOME`, else `~/.ken`). The
   app connects to `http.host` and `http.port` with `http.token`. A host of `*` or `0.0.0.0` means `127.0.0.1`.
   `ken init` writes this section, and `ken service install` keeps `ken-mcp --http` running. So a local Ken needs no
   sign-in and no setup in the app.
3. The sign-in to `KEN_URL` that the app keeps in the macOS Keychain (below).
4. A Ken that answers at `KEN_URL` (default `http://127.0.0.1:8765/mcp`, where `ken-net connect` listens): the app
   signs in there.

When it finds none, the app shows how to get Ken: `ken init` on the Mac that runs Ken, `ken-net connect` on another
machine. It connects when one of them is there. It never prints a token.

## Another machine

On a machine that does not run Ken, run `ken-net connect`, then `ken-tui`. The app opens your browser. On the
consent page, pick **You**, then click **Allow**. The app gets its tokens through OAuth (PKCE and a redirect to
`127.0.0.1` on this machine) and keeps them in the macOS Keychain, item `ken-tui`, with the address `KEN_URL`. It
refreshes them itself. A sign-in for another address (an old Ken Cloud one) does not count: the app signs in again.
To sign out, delete the Keychain item.

Pick **You** to chat through Ask. A sign-in as an agent reads and proposes as that agent, and its chat has no Ask.

The sign-in needs a browser on the same machine. When no browser opens, the app shows the link: open it on this
machine. Over SSH, use a token instead (`ken token add` on the Mac that runs Ken). Type it with `read -rs`, so it
stays out of your shell history:

```
read -rs KEN_TOKEN && export KEN_TOKEN
ken-tui
```

`KEN_URL` and `KEN_TOKEN` also point the app at any other engine (`ken-mcp --http`).

## One call from a script

```
ken-tui call tasks
ken-tui call tell '{"text": "Mira reviewed the layout.", "source": "a script"}'
```

`ken-tui call <tool> '<json args>'` makes one MCP call to the Ken that the app finds (the order above) and prints
the JSON result. It shows no screen and never signs in. When it finds no Ken, it writes "No Ken found: run ken init
first" and exits 1. With nobody signed in to `KEN_URL`, it writes "Run ken-tui and sign in first" and exits 1. Any
other failure is also one line on stderr and exit 1. It never prints a token. The Claude Code hooks
(`ken hook install`) send their reports to Ken this way: to the local engine first.

The refresh token rotates, and the open app and a `ken-tui call` share it. So one refresh runs at a time, under a
lock in the Ken home (`~/.ken/ken-tui-<host>.lock`, or under `KEN_HOME`). Before a refresh, the process reads the
Keychain item again: when another process has stored newer tokens, it uses them and does not refresh. A refresh
that fails does not delete the stored sign-in.

## The chat

With the owner's token (`http.token` of the Ken on this machine) or a sign-in as You, every message goes to Ask, Ken's own chat: a model
loop over all of Ken's tools, as you. The app starts a turn (`POST /turns`) and reads it about once a second (`GET
/turns/{id}`), in one thread, `tui`, so Ken keeps the talk. While Ken works, one dim line shows its step, for example
"Reading your commitments…". `esc` stops the turn (`POST /turns/{id}/stop`). A turn takes 30 to 90 seconds; after 3
minutes the app stops it and says so.

The answer shows Ken's words (their Markdown drawn: bold, `code`, code blocks, headings, lists and links; of any
other mark only the words stay) and one dim line for each write of the turn. A card that the turn raised asks y or n
in the chat. `d` on a
card sends your words with its `card_id` (the card's own thread). `d` on a commitment sends them with its title and
id. When Ken refuses a message, the chat shows why, and your text stays in the input.

Ask answers only the owner: the app asks `GET /threads` once when it connects. With any other token (a sign-in as an
agent, an agent's token), a question ("when is…", "who is…") is answered from `find` and `who_is`, with
no model. Other text goes to `tell`: Ken's reader takes it in, and a change that needs your yes comes back as a card
in the chat.

## Test

```
tui/check.sh              # the frame tests: each state at 90×30, 120×32 and 60×32 against frames/
tui/check.sh --update     # store the frames again; read the diff before a commit
bun tui/frame.tsx 90 30 j j j x       # one frame, after these keys (see frame.tsx for the keys and the states)
PYTHON=engine/.venv/bin/python tui/it.sh   # a local engine on a temp database, then the OAuth sign-in against a fake gateway
```

`it.sh` also presses the console's keys against the engine: `x` with no question, `x` with a note, `⌫` with a
reason and `z`. Last, it talks to Ask with the owner's token, on the fake model of the engine's Ask tests (`FakeLLM`
in `engine/tests/test_ask.py`), so its Python needs the engine's dev dependencies: a question reaches `/turns`, the
answer keeps its list, `esc` stops a turn, a card that a turn raised asks y or n, and `d` sends the card's
`card_id`. It checks the order in which the app finds Ken, and runs `ken-tui call` with only a temp Ken home (no
`KEN_URL`, no `KEN_TOKEN`) against the local engine. It runs `ken-tui call` from two processes at once after the
access token ends: one refresh, and one valid sign-in in the Keychain item. The sign-in as You reaches Ask, and an
ended access token there gets one refresh. A Keychain item for another address is no sign-in.

No test uses a real model or Ken Cloud. `it.sh` makes a test Keychain item and deletes it at the end.
