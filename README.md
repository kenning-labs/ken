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
  <a href="#install"><b>Install</b></a> &nbsp;·&nbsp;
  <a href="https://kenninglabs.com/?ref=github"><b>Try Ken Cloud</b></a> &nbsp;·&nbsp;
  <a href="docs/tour.md">Tour</a>
</p>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/ken-home-dark.webp">
  <img src=".github/assets/ken-home-light.webp" alt="Ken's Home page for an invented design studio. Since you left: a timeline with a lane for each agent and for you. coder uploaded booking beta build 0.4.2 to TestFlight, and its card to ship the beta waits. inbox has a card for the Harbor clinic app. scout found Ana Duarte. writer has a card for the Thursday update for Felix. You noted a call with Priya and renewed the Figma team plan. A blue dot marks each card that waits. Agents read Ken 7 times since midnight. Needs you: a card asks, Update what Ken knows about Harbor clinic app? Now: launch on 12 January. Proposed by inbox, the n8n inbox flow: launch moved to 19 January, because Priya asked for one more review round. Buttons: Yes, update; No, keep it; Discuss in Ask. Due this week: a week strip and four commitments, one of them overdue." width="100%">
</picture>
<p align="center"><sub><b>Home.</b> A lane for each agent and for you. A blue dot is a change that waits for your yes. The data is invented.</sub></p>

## Why

**Every tool remembers only for itself.** Claude's memory stays in Claude, ChatGPT's in ChatGPT, and
your n8n flow keeps its own notes. So you carry your business between them by hand.

**Ken is one ledger for all of them.** Your tools do the work; Ken keeps what they know. Every agent
reads the ledger before it works and proposes updates after.

**New tool? Plug it in. Done with one? Unplug it.** A new tool starts with everything your business
knows. The ledger stays, and it is yours.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/how-it-works-dark.webp">
  <img src=".github/assets/how-it-works-light.webp" alt="Your agents, on any platform (coder on Claude Code, writer on Paperclip, inbox on n8n, scout on Grok, any MCP or HTTP client) propose to Ken and read from it. Ken is the ledger, one SQLite file: 1 secret filter, 2 judge, 3 a card for you. The card goes to you, for example 'Update what Ken knows about Harbor clinic app?' with Yes and No, on Home, in your chat app or with ken decide. Your yes goes back to the ledger." width="100%">
</picture>

1. **Read.** Each agent has its own token and reads what it needs, over MCP or plain HTTP.
2. **Propose.** A write goes through the secret filter, then the judge (when you set a model). Your
   own words land at once. An agent's write, a change to a record or a conflict waits as a card, and
   the agent keeps working.
3. **Decide.** You answer on Home, in your chat app or with `ken decide`. Only your yes changes the
   ledger.

Ken stores and serves. It never acts for you: it sends no email, message or post on your behalf.
Tools and routes: [docs/reference.md](docs/reference.md). Design: [ARCHITECTURE.md](ARCHITECTURE.md).

## What's inside

- **Any platform.** MCP for Claude Code, Codex and other MCP clients; plain HTTP for n8n, a script or
  a phone Shortcut.
- **A token per agent,** each with its own rights. A bot that reads the web can write without reading
  your ledger.
- **A judge on every write** (with a model set). It saves a clear fact, merges a repeat, and holds a
  contradiction until you say which one is right.
- **A secret filter.** A write that holds an API key, a password or a card number is refused.
- **The overnight check** (optional). It finds two records for one thing, stale facts, and small facts
  worth keeping.
- **Yours.** AGPL, one SQLite file, no telemetry. Reads take `as_of`: ask what the ledger said last
  Tuesday.

Every screen of the web app is in [the tour](docs/tour.md).

## Install

Ken is in alpha. Paste the prompt below into Claude Code, Codex, Cursor or any coding agent with a
terminal. It installs Ken on your Mac or Linux machine, connects the agent, and tells you what to do
next.

<details>
<summary><b>The install prompt</b></summary>

```text
Install Ken from https://github.com/kenning-labs/ken: an open-source, self-hosted ledger
that my AI agents share over MCP. Work in my terminal. Never print or repeat a key or a token.

1. Check that `git` and `uv` work. If uv is missing, install it: `brew install uv` on macOS
   with Homebrew, else `curl -LsSf https://astral.sh/uv/install.sh | sh`.
2. Clone: `git clone --depth 1 https://github.com/kenning-labs/ken ~/src/ken`
   (if ~/src/ken already holds this repo, run `git -C ~/src/ken pull` instead).
3. If `node --version` is 22 or newer, build the web UI:
   `cd ~/src/ken/ui && npm ci && npm run build`. Without Node, skip this step. Step 4 copies
   the built UI: after a later build, run step 4 again.
4. Install: `uv tool install --force "$HOME/src/ken/engine[mcp]"`. If `ken` is then not
   found, use the folder that `uv tool dir --bin` prints.
5. Ask me which model Ken should use to check what agents write: my Claude Code login,
   an OpenAI API key, or none for now. Then run `ken init --service` with one of
   `--claude-code`, `--api-key <key>` or `--no-model`, plus `--add-to-claude` if you are
   Claude Code, else `--no-claude`.
6. If you are not Claude Code, connect yourself: add a stdio MCP server named `ken` that
   runs the full path of `ken-mcp` (Codex: `codex mcp add ken -- <full path>`).
7. Run `ken status`. If this session already shows Ken's MCP tools, call `tasks` once to
   check the connection. If it does not, the new server loads only in a new session.
8. Then tell me: whether the engine is live and the connection works; to restart you (a new
   session) if Ken's tools did not show, and then to start with "set up my world"; how to
   open the web UI (`ken-mcp --http`, then http://127.0.0.1:8765; it runs only while that
   terminal stays open); and how to undo it all (the "Uninstall" part of docs/install.md).
```

</details>

**By hand:** [docs/install.md](docs/install.md). **Rather not install anything?**
[Ken Cloud](https://kenninglabs.com/?ref=github) runs it for you: sign in with Google, 7 days free
with no card, then $9.99 a month. [Self-host or Ken Cloud](docs/ken-cloud.md#self-host-or-ken-cloud)
compares the two.

## Benchmark

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/bench-dark.png">
  <img alt="ken-bench, preview run: what is true today? Score out of 100: Ken 92, a to-do file 89, mem0 87. False reports stored, mean per run: Ken 0, to-do file 6.8, mem0 6.6. Ken asks you 53 questions in 16 weeks; the others ask nothing." src=".github/assets/bench-light.png" width="100%">
</picture>

[ken-bench](https://github.com/kenning-labs/ken-bench) is our own benchmark, and a preview: 4
scenarios of 16 weeks of changes, 3 runs each, every system on the same model. No planted false value
reached Ken's store; Ken pays for that with about 3 questions a week. The method, the limits and every
raw answer are in the repo.

## FAQ

<details>
<summary><b>Where does my data go?</b></summary>

This is self-hosted Ken. For Ken Cloud, see [docs/ken-cloud.md](docs/ken-cloud.md).

- Ken keeps everything in `~/.ken`: one config file and one SQLite database, readable only by you.
- The text of a write goes to the model you configure, so it can be judged: OpenAI, your Claude
  Code login, or a local model that keeps it all on your machine.
- Ken sends no telemetry. Apart from those model calls, only `ken push` sends anything, and only if
  you turn it on.
- Ken never reads your mail, chats or calendar itself. Your agents read them with their own tools
  and send Ken what matters.
</details>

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
  <a href="docs/ken-cloud.md">Ken Cloud</a> · <a href="ARCHITECTURE.md">Architecture</a>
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
