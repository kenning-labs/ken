<p align="center">
  <img src=".github/assets/ken-icon.svg" alt="Ken: a blue round character with glasses and a smile" width="88">
</p>

<h1 align="center">Ken</h1>

<p align="center">
  <b>A shared ledger for your agentic systems.</b><br>
  The commitments, people, decisions and rules your business runs on, in one place every agent reads
  and updates: Paperclip, Claude Code, n8n, OpenClaw. You own it.
</p>

<p align="center">
  <a href="https://github.com/kenning-labs/ken/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/kenning-labs/ken/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <img alt="Status: alpha" src="https://img.shields.io/badge/status-alpha-5A5650?style=flat-square">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-5A5650?style=flat-square"></a>
</p>

<p align="center">
  <a href="#install"><b>Install</b></a> &nbsp;·&nbsp;
  <a href="#what-you-get">What you get</a> &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;·&nbsp;
  <a href="#benchmark">Benchmark</a> &nbsp;·&nbsp;
  <a href="#faq">FAQ</a>
</p>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ui-home-dark.webp">
  <img src=".github/assets/ui-home-light.webp" alt="Ken's Home page for an invented design studio. Since you left: one lane for each agent (coder, inbox, scout, writer) and for you, with what each one did today. Agents read Ken 7 times. Needs you: a card asks, Update what Ken knows about Harbor clinic app? Now: launch on 12 January. Proposed by the n8n inbox flow: launch moved to 19 January. Buttons: Yes, update and No, keep it. Due this week: a week calendar and four commitments, one of them overdue." width="100%">
</picture>
<p align="center"><sub><b>Home.</b> What your agents changed and read since you left, what waits for you, and what is due. The data is an invented studio.</sub></p>

## Why

**Every tool remembers only for itself.** Claude's memory stays in Claude. ChatGPT's stays in
ChatGPT. Your Paperclip routine and your n8n flow each keep their own notes. So you carry your
business between them by hand: you are the copy-paste.

**Ken is one ledger for all of them.** Your tools do the work; Ken keeps what they know. Every agent
reads the ledger before it works and proposes updates after. New tool? Plug it in, and it starts
with everything your business knows. Done with one? Unplug it. The ledger stays, and it is yours.

## What you get

<table>
<tr>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ui-card-dark.webp">
  <img src=".github/assets/ui-card-light.webp" alt="A card: Update what Ken knows about Harbor clinic app? Now: launch on 12 January. Proposed by the inbox agent (n8n): launch moved to 19 January, because Priya asked for one more review round. Buttons: Yes, update; No, keep it; Discuss in Ask." width="100%">
</picture>
<b>Agents propose, you decide.</b> A write from an agent waits as a card, next to what the ledger
holds now. The agent gets <code>pending</code> back and keeps working.
</td>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ui-agents-dark.webp">
  <img src=".github/assets/ui-agents-light.webp" alt="Four agents, each with its own colour and rights: coder on Claude Code reads all and proposes all; writer on Paperclip reads projects and people and proposes all; inbox on n8n and scout on Grok are write-only, with no reads. Each one asks first." width="100%">
</picture>
<b>One token per agent, with its own rights.</b> Read only, read and propose, or write-only. A bot
that reads the web can hold a token that cannot read your ledger.
</td>
</tr>
<tr>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ui-ledger-dark.webp">
  <img src=".github/assets/ui-ledger-light.webp" alt="Commitments in lanes. Overdue: send Priya the data processing agreement (Tue 8 Dec). Today: review Mira's booking screens, send Harbor Clinic the revised estimate at 15:00, renew the Figma team plan (done). This week: ship the booking beta to TestFlight (owner: the coder agent, Fri 11 Dec), get the holiday menu photos from Jonas (Mon 14 Dec)." width="100%">
</picture>
<b>The ledger.</b> Commitments, projects, people, decisions and rules, linked. Every change keeps
who made it, the card it went through and its evidence.
</td>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ui-ask-dark.webp">
  <img src=".github/assets/ui-ask-light.webp" alt="Ask: the question 'What is still open on the Harbor Clinic app, and who owns each part?' Ken answers: four tasks are open, three are yours and the coder agent owns the TestFlight beta. The agreement for Priya is overdue, and the revised estimate is due today, with a slot at 15:00. Two changes wait for your yes." width="100%">
</picture>
<b>Ask.</b> Your own chat with the ledger. Ken answers from what it holds, and tells you what
still waits for your yes.
</td>
</tr>
</table>

- **Any platform.** MCP for Claude Code, Codex, Claude Desktop and any other MCP client. Plain HTTP
  for n8n, a script or a phone Shortcut.
- **A judge on every write.** With a model set, Ken saves a clear new fact, merges a repeat, and
  holds a contradiction until you say which one is right.
- **A secret filter.** A write that holds an API key, a password or a card number is refused. Ken
  stores nothing and sends nothing to a model.
- **The overnight check** (optional). Once a night Ken reads the whole ledger and finds two records
  for one thing, facts that went stale, and small facts worth keeping. You answer in the morning.
- **You own it.** AGPL, one SQLite file in `~/.ken`, no telemetry. Reads take `as_of`, so you can
  ask what the ledger said last Tuesday.

## How it works

```mermaid
flowchart LR
    subgraph agents["Your agents, on any platform"]
        cc["Claude Code"]
        pc["Paperclip routine"]
        n8["n8n flow"]
        any["Any MCP or HTTP client"]
    end
    agents -- "read before work" --> L[("Ken ledger<br/>one SQLite file")]
    agents -- "propose a write" --> F["Secret filter"]
    F --> J{"Judge"}
    J -- "your own words,<br/>clear" --> L
    J -- "an agent's write, a change<br/>or a conflict" --> C["Card"]
    C -- "you: yes or no" --> L
```

1. Each agent connects with its own token, over MCP or HTTP. It reads the commitments, people and
   rules it needs (`tasks`, `get_context`, `find`).
2. It proposes what it learned. The secret filter runs first, then the judge (when you set a
   model). Your own words land at once. A write from an agent token, a change to a record, or a
   conflict becomes a card.
3. You answer the card in the terminal app, on Home, in your chat app, or with `ken decide`. Only
   your yes changes the ledger.

Ken stores and serves. It never acts for you: it sends no email, message or post on your behalf. The full tool
list and the HTTP routes are in [docs/reference.md](docs/reference.md). How it is built is in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Install

Ken is in alpha: expect changes. Ken runs on your own Mac or Linux machine. It is fully open source
(AGPL), and your data stays on your machine, in `~/.ken`.

```bash
git clone --depth 1 https://github.com/kenning-labs/ken ~/src/ken
uv tool install --force "$HOME/src/ken/engine[mcp]"    # or: pipx install "$HOME/src/ken/engine[mcp]"
cd ~/src/ken/tui && bun install --frozen-lockfile && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui && cd -
ken init                 # the model, your data, Claude Code and the background service
ken service install      # only if you said no to the background service in ken init
ken                      # the terminal app
```

- **The `[mcp]` extra** gives you `ken-mcp`, the MCP server that your apps and the terminal app talk to.
- **`ken init`** writes `~/.ken/config.yaml`, with an `http` section: `ken-mcp --http` listens only on
  `127.0.0.1:8765`, with a new random token.
- **`ken service install`** keeps the engine and `ken-mcp --http` running, now and at every login
  (launchd on macOS, systemd on Linux).
- **The terminal app** (`ken-tui`, built with [Bun](https://bun.sh) 1.3 or newer) finds the engine on
  this machine by itself: no sign-in, no token to copy. A bare `ken` in a terminal opens it. See
  [tui/README.md](tui/README.md).
- **Claude Code keeps Ken current:** `ken hook install <project folder>`. Its sessions then send Ken a
  short report ([how](docs/reference.md#claude-code-keeps-ken-current)).

Every step, the web UI, the update and the uninstall: [docs/install.md](docs/install.md).

<details>
<summary><b>Or let your coding agent install it</b></summary>

Paste this into Claude Code, Codex, Cursor or any coding agent with a terminal.

```text
Install Ken from https://github.com/kenning-labs/ken: an open-source ledger that my AI agents
share over MCP. It runs on this machine. Work in my terminal. Never print or repeat a key or a token.

1. Check that `git` and `uv` work. If uv is missing, install it: `brew install uv` on macOS
   with Homebrew, else `curl -LsSf https://astral.sh/uv/install.sh | sh`.
2. Clone: `git clone --depth 1 https://github.com/kenning-labs/ken ~/src/ken`
   (if ~/src/ken already holds this repo, run `git -C ~/src/ken pull` instead).
3. If `node --version` is 22 or newer, build the web UI:
   `cd ~/src/ken/ui && npm ci && npm run build`. Without Node, skip this step. Step 5 copies
   the built UI: after a later build, run step 5 again.
4. If `bun --version` is 1.3 or newer, build the terminal app:
   `cd ~/src/ken/tui && bun install --frozen-lockfile && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui`.
   Without Bun, skip this step.
5. Install: `uv tool install --force "$HOME/src/ken/engine[mcp]"`. If `ken` is then not
   found, use the folder that `uv tool dir --bin` prints.
6. Ask me which model Ken should use to check what agents write: my Claude Code login,
   an OpenAI API key, or none for now. Then run `ken init --service` with one of
   `--claude-code`, `--api-key <key>` or `--no-model`, plus `--add-to-claude` if you are
   Claude Code, else `--no-claude`.
7. If you are not Claude Code, connect yourself: add a stdio MCP server named `ken` that
   runs the full path of `ken-mcp` (Codex: `codex mcp add ken -- <full path>`).
8. Run `ken status` and `ken service status`. If this session already shows Ken's MCP tools,
   call `tasks` once to check the connection. If it does not, the new server loads only in a
   new session.
9. Then tell me: whether the engine is live and the connection works; to restart you (a new
   session) if Ken's tools did not show, and then to start with "set up my world"; to type
   `ken` in a terminal for the terminal app (if step 4 built it); that the web UI is at
   http://127.0.0.1:8765 and asks once for `http.token` in ~/.ken/config.yaml; and how to
   undo it all (the "Uninstall" part of docs/install.md).
```
</details>

### On another machine

Use your Ken from a second machine, for example a laptop. `ken-net` connects the two over your own tailnet
([net/README.md](net/README.md)).

First, on the Mac that runs Ken:

1. Make sure that MagicDNS and HTTPS are on in the Tailscale admin console
   ([the steps](net/README.md#set-it-up-one-time-on-the-mac-that-runs-the-engine)).
2. Build `ken-net`: `cd ~/src/ken/net && go build -o ~/.local/bin/ken-net .`
3. Run `ken service install` again. It now also keeps `ken-net serve` running. Open the login link that it
   writes, one time.

Then, on the other machine:

```bash
brew install go bun pipx
git clone --depth 1 https://github.com/kenning-labs/ken ~/src/ken
cd ~/src/ken/net && go build -o ~/.local/bin/ken-net . && cd -
cd ~/src/ken/tui && bun install --frozen-lockfile && bun build --compile ken.tsx --outfile ~/.local/bin/ken-tui && cd -
pipx install "$HOME/src/ken/engine[mcp]"
ken service install --connect    # keeps ken-net connect running: open its login link one time
ken                              # the terminal app
```

- **The first `ken`** opens the consent page of your Ken in the browser. Pick **You**, then click **Allow**.
- **Claude Code keeps Ken current** from this machine too: run `ken hook install <project folder>` for each
  project folder.

## Benchmark

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/bench-dark.png">
  <img alt="ken-bench, preview run: what is true today? Score out of 100: Ken 92, a to-do file 89, mem0 87. False reports stored, mean per run: Ken 0, to-do file 6.8, mem0 6.6. Ken asks you 53 questions in 16 weeks; the others ask nothing." src=".github/assets/bench-light.png" width="100%">
</picture>

[ken-bench](https://github.com/kenning-labs/ken-bench) asks one question: does a system keep the
current state right while things change? Each scenario is 16 weeks of changes, written as chats,
emails and Slack messages, with false reports planted in them. It is our own benchmark, and a
preview: 4 scenarios, 3 runs each, every system on the same model.

No planted false value reached Ken's store in 12 runs. The overall gap is small, and Ken pays for
it with questions: about 3 a week. The method, the limits and every raw answer are in
[ken-bench](https://github.com/kenning-labs/ken-bench).

<details>
<summary><b>All the numbers</b></summary>

| Mean per run | Ken | whole history in the prompt | to-do file | mem0 |
|---|---|---|---|---|
| Planted false values found in the store | **0** | n/a | 6.8 | 6.6 |
| Answers that repeat a planted false value | **0** | 1.8 | 1.8 | 1.3 |
| Answers that give an out-of-date value | 1.0 | **0** | **0** | **0** |
| Current-state score (0 to 1) | **0.92** | 0.87 | 0.89 | 0.87 |
| Yes/no questions to the user in 16 weeks | 53 | 0 | 0 | 0 |

</details>

## Privacy

- Ken keeps everything in `~/.ken`: one config file and one SQLite database, readable only by you.
- The text of a write goes to the model you configure, so it can be judged: OpenAI, your Claude
  Code login, or a local model that keeps it all on your machine.
- Ken sends no telemetry. Apart from those model calls, only `ken push` sends anything, and only if
  you turn it on.
- Ken never reads your mail, chats or calendar itself. Your agents read them with their own tools
  and send Ken what matters.

## FAQ

<details>
<summary><b>How is this different from Claude's or ChatGPT's own memory?</b></summary>

Their memory stays inside that one tool. Ken is one ledger that every tool reads, and you keep it
when you change tools. It holds commitments, people, decisions and rules, not chat notes, and you
approve what agents write.
</details>

<details>
<summary><b>Why not an AGENTS.md file, or a repo of Markdown?</b></summary>

AGENTS.md reaches only the coding tools that read your repo. A repo of Markdown needs git or an API
token in every tool, and nobody checks each change. Ken serves any MCP or HTTP client, and a judge
and you check every write.
</details>

<details>
<summary><b>How is it different from mem0, Zep or Graphiti?</b></summary>

Those are recall libraries for developers who build an app. Ken is for wiring existing agents
together: it tracks commitment state (owner, status, deadline, what waits on what), it holds agent
writes for your approval, and it is one SQLite file with no vector store.
</details>

<details>
<summary><b>Do I have to answer every card?</b></summary>

Today, yes: every write from an agent token waits as a card. Your agents do not wait for you: each
gets <code>pending</code> back and keeps working. In ken-bench, Ken asked about 3 questions a week.
Rules that let routine changes from trusted agents apply on their own are not built yet.
</details>

<details>
<summary><b>Is it ready?</b></summary>

Alpha. We use it every day. Before 1.0, expect breaking changes to config keys and MCP tool
arguments; the database migrates forward on upgrade. Changes are in [CHANGELOG.md](CHANGELOG.md).
</details>

---

<p align="center">
  <b>Docs:</b> <a href="docs/install.md">Install</a> · <a href="docs/reference.md">Reference</a> ·
  <a href="tui/README.md">Terminal app</a> · <a href="ARCHITECTURE.md">Architecture</a>
  <br>
  <b>Questions and ideas:</b> <a href="https://github.com/kenning-labs/ken/discussions">Discussions</a> &nbsp;·&nbsp;
  <b>Bugs:</b> <a href="https://github.com/kenning-labs/ken/issues">Issues</a> &nbsp;·&nbsp;
  <b>Security:</b> <a href="SECURITY.md">SECURITY.md</a>
  <br><br>
  Contributions are welcome: read <a href="CONTRIBUTING.md">CONTRIBUTING.md</a> and the
  <a href="CODE_OF_CONDUCT.md">Code of Conduct</a>. Your first pull request asks you to accept the
  <a href="CLA.md">CLA</a> with one click.
  <br><br>
  Ken is licensed under the <a href="LICENSE">AGPL-3.0</a>. Made by Kenning Labs.
</p>
