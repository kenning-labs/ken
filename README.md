# Ken

Ken keeps the commitments, people, decisions and rules that your AI agents read and update over MCP. Agents
propose writes, and you approve them. Ken runs on your own machine, in `~/.ken`. It is alpha. This file is the
whole install: a coding agent can follow it from top to bottom. Never print a token or a key.

## Install on the Ken Mac

The Ken Mac is the one machine (macOS or Linux) that runs the engine. It needs `git`, [uv](https://docs.astral.sh/uv/)
and [Bun](https://bun.sh) 1.3 or newer. On macOS: `brew install uv bun go` (Go is for "Another machine").

```bash
git clone --depth 1 https://github.com/kenning-labs/ken ~/src/ken && mkdir -p ~/.local/bin
uv tool install --force "$HOME/src/ken/engine"         # ken and ken-mcp; uv gets Python 3.11+ if needed
(cd ~/src/ken/tui && bun install --frozen-lockfile && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui)
ken init
```

- No `ken` on PATH: run `uv tool update-shell`, then open a new terminal.
- `ken init` asks for the model that checks what agents write (an OpenAI key, your Claude Code login, or none),
  then whether to add Ken to Claude Code (say no, see "Connect an agent") and to run Ken in the background (say yes).
- An agent with no terminal runs `ken init --service --no-claude` with `--claude-code`, `--api-key KEY` or
  `--no-model`: ask the user which. For a key, the user runs `ken init` in a terminal (it hides the key).
- The background service (launchd, or systemd on Linux) keeps the engine and `ken-mcp --http` running, now and
  at every login. `ken-mcp --http` listens on `http://127.0.0.1:8765` only.
- In a terminal, `ken` with no arguments opens the terminal app.

## Connect an agent

Each app signs in to Ken as one agent, with OAuth. `?agent=<name>` names it (a-z, 0-9, `-`): give each project
folder its own name. Run the add in the project folder of the app (Ask in the terminal app gives the same steps):

| App | Add Ken | Sign in |
|---|---|---|
| Claude Code | `claude mcp add --transport http --scope project ken "http://127.0.0.1:8765/mcp?agent=<name>"` (never `--scope user`) | `/mcp`, pick **Authenticate** |
| Codex (CLI) | `codex mcp add ken --url "http://127.0.0.1:8765/mcp?agent=codex"` (one server for all folders) | `codex mcp login ken` |
| OpenCode | `opencode mcp add ken --url "http://127.0.0.1:8765/mcp?agent=<name>"` | `opencode mcp auth ken` |
| Grok Build (`grok`) | `grok mcp add --transport http --scope project ken "http://127.0.0.1:8765/mcp?agent=<name>"` | `/mcps`, pick ken, press `i` |
| Cursor (Grok Build desktop) | `~/.cursor/mcp.json`: `{"mcpServers": {"ken": {"url": "http://127.0.0.1:8765/mcp", "headers": {"Authorization": "Bearer <token>"}}}}` | a token (Ken refuses its web callback), then restart it |

On Ken's consent page, pick **A new agent** (Read and propose), an agent you have, or **You**, then click
**Allow**. Then say "set up my world" in the app. For a client that cannot sign in,
`ken token add <name> --rights read,propose` on the Ken Mac prints a token one time: send it as
`Authorization: Bearer <token>`. `ken token revoke <name>` ends that agent's sign-in or token. Cloud apps
(claude.ai, ChatGPT, the Grok app) cannot reach a Ken on your computer.

## Claude Code hooks

`ken hook install <project folder>` writes hooks into `<folder>/.claude/settings.local.json` (`ken hook uninstall`
takes them out). A session there sends Ken a short report after 30 minutes with no turn, at least every hour while
it works, and before it compacts. Restart a session that runs now.
[How it works](docs/reference.md#claude-code-keeps-ken-current).

## Another machine

`ken-net` puts the Ken Mac on your own tailnet, with Tailscale built in ([net/README.md](net/README.md)).
First, on the Ken Mac, one time:

1. In the Tailscale admin console (<https://login.tailscale.com/admin/dns>), turn on MagicDNS and HTTPS Certificates.
2. `(cd ~/src/ken/net && go build -o ~/.local/bin/ken-net .)`, then `ken service install`. It now also keeps
   `ken-net serve` running. Open the login link that it writes, one time.

Then, on the other Mac, `brew install uv bun go`, run the first three lines of the install (not `ken init`), then:

```bash
(cd ~/src/ken/net && go build -o ~/.local/bin/ken-net .)
ken service install --connect    # keeps ken-net connect on 127.0.0.1:8765: open its login link, same account
ken                              # the terminal app signs in: pick You, then click Allow
```

Here `http://127.0.0.1:8765/mcp` goes to the Ken Mac, so "Connect an agent" and the hooks work the same. The hooks
send through the terminal app's sign-in (in the macOS Keychain): run `ken` first. On Linux, use a token
([tui/README.md](tui/README.md)).

## Check it works

```bash
ken service status    # each job: running or not, and its last log line
ken status            # on the Ken Mac: the engine is live or stale, and what Ken holds
ken-net status        # each tailnet node: running or not, its name and its login
```

Data: `~/.ken/config.yaml`, `~/.ken/ken.db` and a daily copy in `~/.ken/backups/`. Logs: `~/.ken/logs/` (`engine.log`,
`mcp.log`, `net.log`; on Linux the first two are in `journalctl --user -u ken -u ken-mcp`) and `~/.ken/hooks/hooks.log`.

## Update

Ken updates itself to each new release (a `v*` tag on `main`), never to plain `main`. The service checks every
hour, on the Ken Mac and on each other machine. It copies `ken.db` to `~/.ken/backups/`, checks out the tag in
`~/src/ken`, runs the `uv tool install`, `bun` and `go build` lines again (for the apps that are installed), restarts
the jobs and checks that they answer. When the check fails, it goes back to the version it had and skips that
release. `ken update` does it now; `ken update --check` only says what it would do. The log is
`~/.ken/logs/update.log`. The database migrates forward on start. Before 1.0, config keys and tools can change:
read [CHANGELOG.md](CHANGELOG.md).

## Uninstall

```bash
ken service uninstall                  # stops and removes every job
ken hook uninstall <project folder>    # each folder with hooks
claude mcp remove ken                  # in each folder that you connected
uv tool uninstall ken-engine && rm -f ~/.local/bin/ken-tui ~/.local/bin/ken-net
rm -rf ~/.ken ~/src/ken                # your data and the clone: this cannot be undone
```

Then remove the tailnet nodes (`ken`, `ken-<host>`) in the Tailscale admin console. License: [AGPL-3.0](LICENSE).
