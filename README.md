<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ken-hero-dark.svg">
    <img alt="Ken: a pixel eye that blinks, beside the word ken" src=".github/assets/ken-hero-light.svg" width="880">
  </picture>
</p>

<h3 align="center">A shared ledger for all your agents, on all your machines.</h3>

<p align="center">
  <a href="#how-data-gets-into-ken">How data gets in</a> ·
  <a href="#install">Install</a> ·
  <a href="#connect-an-agent">Connect an agent</a> ·
  <a href="docs/reference.md">Reference</a>
</p>

Run one Ken server, on a machine that stays on. Every other machine of yours, and each agent on it, reaches the
server over your own Tailscale network (tailnet).

Agents reach Ken through MCP. Ken also has an [HTTP API](docs/reference.md#http) and a terminal app.

By default, Ken keeps commitments, people and decisions. You can add any kind of entity, with links to other
entities. Agents propose writes, and Ken's gate decides what lands. What it is unsure of, and what an agent sends
with its own sign-in, waits as a card: one question that you answer yes or no. Ken never acts on its own outside its
ledger.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset=".github/assets/ken-tailnet-phone.svg">
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ken-tailnet-dark.svg">
    <img alt="Three machines (a laptop, a desktop and a cloud VM), each with Ken at 127.0.0.1:8765, reach one always-on Ken server through ken-net on your tailnet. The server keeps the ledger (commitments, people, decisions, your own kinds) and the cards that wait for your yes or no." src=".github/assets/ken-tailnet-light.svg" width="880">
  </picture>
</p>

## How data gets into Ken

Install the hooks once (`ken hook install <project folder>`). Every Claude Code session in that folder then reports
to Ken on its own. You never check that the agent called Ken.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset=".github/assets/ken-hooks-phone.svg">
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ken-hooks-dark.svg">
    <img alt="How data gets into Ken. A Claude Code session in a project folder: after 30 minutes with no turn, every hour it works, and before it compacts, a hook starts a headless fork of the session, with no tools. The fork writes a short report, and the hook tells Ken. Ken's gate reads it: a clear commitment, 'Send Maya the brief, Thu', lands in the ledger, and a card, 'Save person: Maya, leads the beta design', waits for your yes or no. An agent that calls Ken's MCP tools, and you in Ask, the terminal app's chat, reach Ken too." src=".github/assets/ken-hooks-light.svg" width="880">
  </picture>
</p>

1. After 30 minutes with no turn, at least every hour while the session works, and before it compacts, a hook
   starts a headless fork of the session, with no tools and no MCP servers. Your open session gets no extra turn.
2. The fork writes a short report: what you decided, what you committed to, what got done, and what it learned
   about a person or a project.
3. The hook sends the report to Ken through the terminal app (`ken-tui call tell`). Ken gets only the report:
   never the session log, a tool's output or a file. A report that holds a secret is refused.
4. Ken's gate lands what is clear and asks you about the rest, as cards.
   [How the fork runs](docs/reference.md#claude-code-keeps-ken-current).

There are two other ways in. An agent calls Ken's MCP tools (see [Connect an agent](#connect-an-agent)). You tell
Ken in Ask, the terminal app's chat. Ken has no connectors of its own: what it knows comes from your agents and you.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset=".github/assets/ken-terminal-phone.svg">
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ken-terminal-dark.svg">
    <img alt="The Ken terminal app: three cards wait for your yes or no, the first from a Claude Code session; under them, today's commitments, the next 7 days, and what agents wrote with no card. On the right, the selected card: now, proposed, and what yes and no do." src=".github/assets/ken-terminal-light.svg" width="880">
  </picture>
  <br><sub>The terminal app, on sample data: a card from a Claude Code session waits for your yes.</sub>
</p>

## Install

Ken is alpha. This file is the whole install: a coding agent can follow it from top to bottom. Agents: never print
a token or a key.

Each machine needs macOS or Linux, `git`, [uv](https://docs.astral.sh/uv/), [Bun](https://bun.sh) 1.3 or newer and
[Go](https://go.dev). On macOS: `brew install uv bun go`. You also need a [Tailscale](https://tailscale.com) account
(the free Personal plan covers it). Ken has Tailscale built in: no Tailscale app is needed.

### 1. Build, on every machine

```bash
git clone --depth 1 https://github.com/kenning-labs/ken ~/src/ken \
  && mkdir -p ~/.local/bin
uv tool install --force "$HOME/src/ken/engine"
(cd ~/src/ken/tui && bun install --frozen-lockfile \
  && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui)
(cd ~/src/ken/net && go build -o ~/.local/bin/ken-net .)
```

- `uv tool install` puts `ken` and `ken-mcp` on PATH, and gets Python 3.11+ if needed. No `ken` on PATH: run
  `uv tool update-shell`, then open a new terminal.
- The last two lines build the terminal app (`ken-tui`) and `ken-net`, which puts Ken on your tailnet.

### 2. On the Ken server

Pick the machine that stays on: it keeps the ledger. In the Tailscale admin console
(<https://login.tailscale.com/admin/dns>), turn on MagicDNS and HTTPS Certificates. Then:

```bash
ken init
```

- `ken init` asks for the model that checks what agents write (an OpenAI key, your Claude Code login, or none),
  then whether to run Ken in the background (say yes). It adds Ken to no app: see "Connect an agent".
- The background service (launchd, or systemd on Linux) keeps three jobs running, now and at every login: the
  engine, `ken-mcp --http` on `http://127.0.0.1:8765` only, and `ken-net serve`.
- `ken init` then prints a Tailscale login link. Open it one time, and log in with the account of your tailnet.
- An agent with no interactive terminal runs `ken init --service` with `--claude-code` or `--no-model`: ask the
  user which, then show the user the login link. For an OpenAI key, the user runs `ken init` in a terminal (it
  hides the key).
- On a Linux server, `loginctl enable-linger $USER` keeps the jobs running after you log out.

### 3. On each other machine

```bash
ken service install --connect
ken
```

- `ken service install --connect` keeps `ken-net connect` running on `127.0.0.1:8765`, now and at every login. It
  prints a Tailscale login link: open it one time, with the same account.
- `ken` opens the terminal app, and the app opens your browser to sign in to Ken. Pick **You** (you, with all your
  rights), then click **Allow**. The app keeps the sign-in in the macOS Keychain.
- An agent runs the lines up to `ken service install --connect`, shows the user the login link, then asks the user
  to run `ken` in a terminal.
- No browser or no Keychain (Linux, a VM, over SSH): on the Ken server, `ken token add <name> --rights read,propose`
  prints a token one time. Here, run `read -rs KEN_TOKEN && export KEN_TOKEN` and paste it, in the shell that
  starts `ken` or Claude Code. The terminal app and the hooks then use it, and its writes wait as cards
  ([tui/README.md](tui/README.md#another-machine)).
- There is no `ken init` here: the ledger stays on the Ken server.

## Connect an agent

The address `http://127.0.0.1:8765/mcp` is the same on every machine. On the Ken server it is the engine. On your
other machines it is `ken-net connect`, which takes each call over your tailnet to the Ken server.

Each app signs in to Ken as one agent, with OAuth. `?agent=<name>` names it (a-z, 0-9, `-`): give each project
folder its own name. Run the add in the project folder of the app (Ask in the terminal app gives the same steps):

| App | Add Ken | Sign in |
|---|---|---|
| Claude Code | `claude mcp add --transport http --scope project ken "http://127.0.0.1:8765/mcp?agent=<name>"` (never `--scope user`) | `/mcp`, pick **Authenticate** |
| Codex (CLI) | `codex mcp add ken --url "http://127.0.0.1:8765/mcp?agent=codex"` (one server for all folders) | `codex mcp login ken` |
| OpenCode | `opencode mcp add ken --url "http://127.0.0.1:8765/mcp?agent=<name>"` | `opencode mcp auth ken` |
| Grok Build (`grok`) | `grok mcp add --transport http --scope project ken "http://127.0.0.1:8765/mcp?agent=<name>"` | `/mcps`, pick ken, press `i` |
| Cursor (now the Grok Build desktop app) | the JSON below, in `~/.cursor/mcp.json` | a [token](#token), then restart it |

Cursor's OAuth sign-in uses a cursor.com callback, which Ken refuses. So Cursor sends a token:

```json
{"mcpServers": {"ken": {"url": "http://127.0.0.1:8765/mcp",
  "headers": {"Authorization": "Bearer <token>"}}}}
```

On Ken's consent page, pick **A new agent** (Read and propose), an agent you have, or **You**, then click
**Allow**. Then say "set up my world" in the app.

<a id="token"></a>For a client that cannot sign in, `ken token add <name> --rights read,propose` on the Ken server
prints a token one time: send it as `Authorization: Bearer <token>`. `ken token revoke <name>` ends that agent's
sign-in or token. Cloud apps (claude.ai, ChatGPT, the Grok app) cannot reach a Ken on your tailnet.

## Claude Code hooks

```bash
ken hook install <project folder>
```

- It writes the hooks into `<project folder>/.claude/settings.local.json`. `ken hook uninstall <project folder>`
  takes them out.
- Restart any Claude Code session already open in that folder.
- Each report is one headless Claude run on your plan (two when Ken asks back), with `hook.model` (default
  `sonnet`). [How it works](docs/reference.md#claude-code-keeps-ken-current).
- On your other machines, the hooks use the terminal app's sign-in: run `ken` there first, or set `KEN_TOKEN`.

## Check it works

```bash
ken service status    # each job: running or not, and its last log line
ken status            # on the Ken server: the engine (live or stale) and what Ken holds
ken-net status        # each tailnet node: running or not, its name and its login
```

Data, on the Ken server: `~/.ken/config.yaml`, `~/.ken/ken.db` and a daily copy in `~/.ken/backups/`. Logs:
`~/.ken/logs/` (`engine.log`, `mcp.log`, `net.log`; on Linux the first two are in
`journalctl --user -u ken -u ken-mcp`) and `~/.ken/hooks/hooks.log`.

## Update

Ken updates itself to each new release (a `v*` tag on `main`), never to plain `main`. The service checks every
hour, on the Ken server and on each other machine. It copies `ken.db` to `~/.ken/backups/` (on the Ken server),
checks out the tag in `~/src/ken`, runs the build lines again (for the apps that are installed), restarts the jobs
and checks that they answer. When the check fails, it goes back to the version it had and skips that release.

```bash
ken update            # update now
ken update --check    # only say what it would do
```

The log is `~/.ken/logs/update.log`. The database migrates forward on start. Before 1.0, config keys and tools can
change: read [CHANGELOG.md](CHANGELOG.md).

## Uninstall

```bash
ken service uninstall                  # stops and removes every job
ken hook uninstall <project folder>    # each folder with hooks
uv tool uninstall ken-engine && rm -f ~/.local/bin/ken-tui ~/.local/bin/ken-net
rm -rf ~/.ken ~/src/ken                # your data and the clone: this cannot be undone
```

Then take Ken out of each app that you connected:

```bash
claude mcp remove ken      # Claude Code, in each folder
codex mcp remove ken       # Codex
grok mcp remove ken        # Grok Build, in each folder
opencode mcp logout ken    # OpenCode, then delete the ken server from opencode.json
```

In Cursor, delete `ken` from `~/.cursor/mcp.json`. Then remove the tailnet nodes (`ken`, `ken-<host>`) in the
Tailscale admin console. License: [AGPL-3.0](LICENSE).
