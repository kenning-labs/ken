# Install Ken by hand

The quick way is the prompt at the top of the [README](../README.md): paste it into your coding
agent, and the agent does these steps for you. This page is the same install, one step at a time.

Ken runs on your own machine, fully open source. You need macOS or Linux, `git`, and
[uv](https://docs.astral.sh/uv/) (or pipx). uv fetches Python 3.11 or newer if you do not have it.
For the terminal app you also need [Bun](https://bun.sh) 1.3 or newer, and for the web UI Node 22 or
newer, once, to build them.

## 1. Install

```bash
brew install uv          # skip if you have uv. Linux: curl -LsSf https://astral.sh/uv/install.sh | sh
git clone --depth 1 https://github.com/kenning-labs/ken ~/src/ken
cd ~/src/ken/ui && npm ci && npm run build && cd -     # the web UI; skip it if you have no Node
uv tool install --force "$HOME/src/ken/engine[mcp]"    # or: pipx install --force "$HOME/src/ken/engine[mcp]"
cd ~/src/ken/tui && bun install --frozen-lockfile && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui && cd -
```

This gives you three commands: `ken` (the engine and the CLI), `ken-mcp` (the MCP server that
your apps talk to) and `ken-tui` (the terminal app). The `[mcp]` extra is necessary: without it,
there is no `ken-mcp`, so no `ken-mcp --http` for the terminal app and the web UI. If your shell
cannot find the commands, add the folder that `uv tool dir --bin` prints to your `PATH`. The
install copies the built web UI: if you build it later, run the `uv tool install` line again.

<details>
<summary>No web UI? One line, no clone</summary>

```bash
uv tool install 'ken-engine[mcp] @ git+https://github.com/kenning-labs/ken#subdirectory=engine'
```

This install has no web UI: the built UI is not in git, so `http://127.0.0.1:8765` shows "The web
UI is not built". It has no terminal app either: build `ken-tui` from a clone, as above. Everything
else works. The PyPI release is not out yet.
</details>

## 2. Set it up

```bash
ken init
```

`ken init` asks three things, then tells you what is ready:

1. **The model** that checks what your agents write and reads plain-text reports: an OpenAI API
   key, your Claude Code login, another OpenAI-compatible API, or none for now.
2. **Claude Code:** whether to add Ken as an MCP server for all your projects.
3. **The background service:** whether to run the engine and `ken-mcp --http` now and at every
   login (launchd on macOS, a systemd user service on Linux).

It also writes an `http` section into `config.yaml`: `ken-mcp --http` listens only on
`127.0.0.1:8765`, with a new random owner token (`http.token`). The terminal app and the Claude Code
hooks find the engine there. `ken init` never prints the token. A config from an earlier version
gets the section added; the rest of the file stays as it is.

<p align="center">
<img alt="ken init in a terminal: the KEN wordmark, a model choice, then four steps marked done: Model, Your data, Claude Code (added as ken), Background (runs now and at every login). Last: Ken is ready." src="../.github/assets/ken-init.gif" width="720">
</p>

With no terminal (an agent runs it), pass the answers as flags:

| Flag | What it does |
|---|---|
| `--claude-code` | use your Claude Code login (needs `claude` on `PATH`) |
| `--api-key KEY` (and `--base-url URL`) | an OpenAI key, or a key for another OpenAI-compatible API |
| `--no-model` | no model for now: typed writes work, with no duplicate or conflict check, and `tell` reports are not read |
| `--add-to-claude` / `--no-claude` | add Ken to Claude Code (`claude mcp add --scope user ken`), or skip it |
| `--service` / `--no-service` | install the background service (`ken service install`), or skip it |

Your data is in `~/.ken` (or `KEN_HOME`): one `config.yaml` and one SQLite file, readable only by
you. If Claude Code already has a server named `ken`, `ken init` keeps it and adds this engine as
`ken-local`.

**Without the service**, run `ken run` and `ken-mcp --http` in two terminals and keep them open.
Writes wait for the engine: with the engine stopped, a write returns `queued` and applies when the
engine starts. `ken service install` refuses while an engine or a `ken-mcp --http` that you started
by hand runs: stop them first (Ctrl-C).

## 3. Connect your agents

Every MCP client runs the same command: the full path of `ken-mcp` (`which ken-mcp`).

| Client | How |
|---|---|
| The terminal app | `ken` (or `ken-tui`). It finds the engine on this machine by itself, in `~/.ken/config.yaml` (or `KEN_HOME`). See [tui/README.md](../tui/README.md) |
| Claude Code | `ken init --add-to-claude` does it. By hand: `claude mcp add --scope user ken -- "$(which ken-mcp)"` |
| Codex | `codex mcp add ken -- "$(which ken-mcp)"` |
| Claude Desktop | Settings, Developer, Edit Config. Add `"ken": {"command": "/full/path/to/ken-mcp"}` under `mcpServers`, then restart the app |
| Cursor and other MCP clients | a stdio server named `ken` with the command `/full/path/to/ken-mcp` |
| A script, n8n, a phone Shortcut | HTTP, see [Apps that need a URL](#apps-that-need-a-url) |

An app loads a new MCP server when it starts: open a new session (or restart the app) after you
add Ken. Then, in Claude Code, say **"set up my world"**. Claude reads what it can already reach and
proposes your people, projects and documents in batches. Ken saves nothing until you say yes.

To keep Ken current from your Claude Code sessions in one project, run
`ken hook install <project folder>` ([how](reference.md#claude-code-keeps-ken-current)).

<p align="center">
<img alt="In Claude: 'set up my world'. Claude reads, lists your people, projects and preferences, and asks first. You answer 'keep everything', and Claude confirms: your world is set up." src="../.github/assets/ken-card.gif" width="400">
</p>

### Connect an app as one agent (sign in)

An app that speaks MCP over HTTP can sign in to Ken, with no token to paste. Ken shows a page in your
browser: **Connect as** a new agent (the default, with **Read and propose**), an agent you have, or
**You**. The app then acts as that one agent: its writes are cards for you, and Pause and Revoke on its
page stop it. Nearly every app needs only Read and propose.

Add Ken to Claude Code **in the project folder**, with the agent's name at the end of the address:

```bash
cd ~/dev/my-project
claude mcp add --transport http --scope project ken "http://127.0.0.1:8765/mcp?agent=my-project"
```

Then run `/mcp` in Claude Code and pick **Authenticate**. Allow in the browser. Claude Code keeps one
sign-in per address, so each folder gets its own agent. Do not add this address at user level
(`--scope user`): one user-level entry gives every folder the same agent, with the same rights.

Use the address exactly as `http.url` gives it (default `http://127.0.0.1:<port>`). The page answers
only you: a browser on this computer, or a call with your `http.token`. To end a sign-in, run
`ken token revoke <name>`, or revoke that one token on the agent's page.

Claude Code on another computer than your browser (over SSH): the browser must reach Ken's address
too, for example with `ssh -L 8765:127.0.0.1:8765 <host>`. Run `claude mcp login ken --no-browser` in
the project folder: it prints the sign-in address. Open it, Allow, and paste the address that Ken shows
after Allow at the prompt of Claude Code.

### One token per agent

Your own apps on your machine act as you. Give every other agent its own token, with only the
rights it needs:

```bash
ken token add coder --rights read,propose     # reads everything, proposes writes
ken token add scout --rights propose          # write-only: a bot that reads the web
ken token add crm --rights propose:people     # proposes people, reads nothing
ken token list
ken token revoke scout
```

Rights: `read`, `propose`, `decide`, `inbox`, `as-owner`, or one kind (`read:tasks`,
`propose:people`; kinds: tasks, events, people, projects, assets, preferences, facts, decisions). A kind
that an agent defines (`define_kind`) has no right of its own: only plain `read` and `propose` cover it.
Every write from an agent token becomes a card for you. Only a token with `decide` (yours) can answer a card.
The web UI's **Agents** page makes the same tokens, with the setup text for each platform:

<p align="center">
<img alt="Plug in an agent: a name, where it runs (Claude Code, Paperclip, Grok Bot, Grok Build, Codex, n8n, any MCP or HTTP client), and its rights (read only, read and propose, write-only)." src="../.github/assets/ui-plug-in.webp" width="100%">
</p>

## 4. Open the web UI

`ken-mcp --http` serves the MCP endpoint and the web UI on http://127.0.0.1:8765. The background
service keeps it running. Without the service, run `ken-mcp --http` in a terminal and keep it open.

- **Once a token exists** (`http.token`, which `ken init` sets, or any `ken token add`): the UI asks
  once for the owner's token, `http.token` in `~/.ken/config.yaml`. An agent token cannot log in.
  The session is a cookie (HttpOnly, SameSite=Strict, Secure on HTTPS) for 7 days, kept in memory,
  so a restart logs you out.
- **No token set, and no agent tokens:** the UI opens with no login. On localhost, every local
  caller is you.

The UI calls the same MCP tools as your agents. Its pages: **Home** (what changed, what needs
you, what is due), **Ask** (your own chat with Ken, needs a model), **Ledger** (commitments,
projects, people, decisions, rules), **Analytics**, **Agents** and **Settings**.

## Apps that need a URL

claude.ai, ChatGPT, another machine and your phone cannot start `ken-mcp` on your machine. Serve
Ken over HTTP and put it behind a tunnel or a reverse proxy that you control. `ken init` already
wrote the `http` section, and the background service runs `ken-mcp --http`:

```yaml
# ~/.ken/config.yaml
http:
  host: 127.0.0.1
  port: 8765
  token: "a-long-random-secret"
```

```bash
claude mcp add --transport http ken https://<your-host>/mcp --header "Authorization: Bearer <token>"
```

An app that cannot send a header can use `https://<your-host>/t/<token>/mcp`. The token is the only
lock, so treat that URL like a password. Ken refuses to listen beyond localhost without a token.

## Update

```bash
git -C ~/src/ken pull
cd ~/src/ken/ui && npm ci && npm run build && cd -
uv tool install --force "$HOME/src/ken/engine[mcp]"
cd ~/src/ken/tui && bun install --frozen-lockfile && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui && cd -
ken service install      # restarts the engine and ken-mcp --http on the new version
```

The database migrates forward on start. Before 1.0, config keys and tool arguments can change:
read the [CHANGELOG](../CHANGELOG.md).

## Uninstall

```bash
ken service uninstall    # if you installed the service: stops the engine and ken-mcp --http
claude mcp remove ken    # if you added it to Claude Code
uv tool uninstall ken-engine
rm -f ~/.local/bin/ken-tui
rm -rf ~/.ken ~/src/ken  # your data and the clone: this cannot be undone
```

## Check it

```bash
ken --version
ken status               # engine: live or stale, and what Ken holds
ken service status       # the engine and ken-mcp --http
ken cards                # the open cards
```
