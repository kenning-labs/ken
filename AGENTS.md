# AGENTS.md: for coding agents that work on Ken

This file is for a coding agent (Claude Code, Codex, Cursor) that changes this repository.
If you are an agent that *uses* Ken, go to [the last section](#if-you-are-an-agent-that-uses-ken).

## What Ken is

Ken is a context engine behind an MCP server. It keeps one person's tasks, people, projects,
preferences and events in one SQLite file. AI apps and agents read that context and write back
through typed MCP tools. Every write goes through a consent gate: a judge checks it, and a write
the judge is not sure of becomes a card that the person answers.

Agents run **outside** Ken, as MCP clients. Ken itself runs three model jobs: the judge, the
reader of free-text `tell` reports, and the nightly Dreamer.

## Where things are

| Path | What it holds |
|---|---|
| `engine/src/ken/mcp_server.py` | the MCP tools and the HTTP front door |
| `engine/src/ken/consent/` | the gate and the judge: the only path to a write |
| `engine/src/ken/captures.py` | the typed writes behind the MCP tools |
| `engine/src/ken/agents/assistant.py` | the reader of `tell` reports ("kip") |
| `engine/src/ken/dream.py`, `maintain.py` | the nightly check and the stale-task pass |
| `engine/src/ken/memory/store.py`, `db.py` | the store and the schema |
| `engine/tests/` | the tests |

[ARCHITECTURE.md](ARCHITECTURE.md) has the full map.

## Set up and check

The engine needs Python 3.11 or newer.

```bash
cd engine
python3.12 -m venv .venv
.venv/bin/pip install -e '.[dev,mcp]'
.venv/bin/python -m pytest -q
.venv/bin/python -m ruff check .
```

Run the tests and the linter before you open a pull request. CI runs both, and it scans each
push for secrets.

## Rules

1. **Every write goes through the gate.** Do not write to the store from a new place. Do not add
   a path that applies a write with no judge and no card.
2. **Test data is fictional.** Invented people, companies, numbers and chats. Never paste real
   names, chats or work data, also not "lightly trimmed".
3. **No secrets in the repo.** A real config lives in `~/.ken/config.yaml`. Only
   `engine/config.example.yaml` is tracked, with placeholders.
4. **One concern for each pull request.** Add or change the tests for the behavior you change.
5. **A change to an MCP tool** also changes `TOOL_LABELS` in `mcp_server.py` and the tools table
   in the README.
6. **A change to the `tell` prompt** in `agents/assistant.py` needs a new run of
   `ken eval reconcile`. Give the result in the pull request.
7. **Do not build on the in-engine agent framework.** `agents/base.py`, `registry.py`,
   `capabilities.py`, `schedule.py` and the `~/.ken/agents/` drop-in folder are from an older
   design and are planned for removal. Do not add an in-engine agent, a connector or a new use
   of these files. A new job that needs data from outside is an MCP client.

## If you are an agent that uses Ken

You need only the MCP tools. The server's own instructions and the tool descriptions are the
contract. In short:

- **Read first.** Call `tasks()`, then `get_context(task_id)`, and start from that.
- **Write with the typed tools** when you know the kind of write (`add_task`, `remember`,
  `log_event`, `complete_task`). Use `tell(text, source)` for a free-text report.
- **Trust the outcome.** Every write returns what happened and the ids of the cards it raised.
  Never say that something is saved unless the outcome says so.
- **Cards belong to the person.** Only the person's own token can answer a card with `decide`.
  An agent with its own token (`http.agent_tokens`) gets a card for each write.
- **Learn the answers.** At the start of a run, call `events(since=<your last run>, answers=true)`
  to see how the person answered your cards.
