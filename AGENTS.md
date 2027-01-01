# AGENTS.md: for coding agents that work on Ken

This file is for a coding agent (Claude Code, Codex, Cursor) that changes this repository.
If you are an agent that *uses* Ken, go to [the last section](#if-you-are-an-agent-that-uses-ken).
If you were asked to *install* Ken, follow the prompt under "Install" in [README.md](README.md)
(or [docs/install.md](docs/install.md), the same steps by hand).

## What Ken is

Ken is a context engine behind an MCP server. It keeps one owner's (a person's or a company's)
commitments, people, projects, preferences and events in one SQLite file. AI apps and agents read that
context and propose writes through typed MCP tools. Every write goes through a consent gate: a
judge checks it, and a write the judge is not sure of becomes a card that the owner answers.

Agents run **outside** Ken, as MCP clients. Ken itself runs four model jobs: the judge, the
reader of free-text `tell` reports (`reconcile()`, author tag "ken"), the nightly Dreamer, and Ask
(`ask.py`), the owner's own chat with Ken.

## Where things are

| Path | What it holds |
|---|---|
| `engine/src/ken/mcp_server.py` | the MCP tools and the HTTP front door |
| `ui/`, `engine/src/ken/webui.py` | the web UI (React, Vite) and the engine code that serves its build |
| `engine/src/ken/consent/` | the gate and the judge: the only path to a write |
| `engine/src/ken/captures.py` | the typed writes behind the MCP tools |
| `engine/src/ken/agents/assistant.py` | the reader of `tell` reports (the reconciler) |
| `engine/src/ken/ask.py` | Ask: the owner's chat, its message types and the Jev pick |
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
   in `docs/reference.md`.
6. **A change to the `tell` prompt** in `agents/assistant.py` needs a new run of
   `ken eval reconcile`. Give the result in the pull request. A change to the judge's durable
   question (`consent/judge.py`) needs a new run of `ken eval durable`.
7. **No agents inside the engine.** The engine runs `reconcile()`, the judge, the maintainer,
   the Dreamer and the owner's Ask, and nothing else. Do not add an in-engine agent, a connector or a scheduler
   for one. A new job that needs data from outside is an MCP client.

## If you are an agent that uses Ken

You need only the MCP tools. The server's own instructions and the tool descriptions are the
contract. In short:

- **Read first.** Call `tasks()`, then `get_context(task_id)`, and start from that.
- **Write with the typed tools** when you know the kind of write (`add_task`, `remember`,
  `log_event`, `complete_task`). Use `tell(text, source)` for a free-text report.
- **Trust the outcome.** Every write returns what happened and the ids of the cards it raised.
  Never say that something is saved unless the outcome says so.
- **Write what stays true.** The note of a person, a project or an asset says what the thing is, why
  it matters and where to look (a link). It does not tell how the thing is today: no count, version,
  list of contents, progress or "not yet" state. Ken refuses such a note as `volatile`. Send it again
  with only what stays true, or send the facts with `tell`.
- **Answer Ken's questions.** When a write's answer has `questions` (is it the same record? which value is
  true now?), answer each with `clarify(card_id, answer)`. Keep one `source` per session: a newer card from
  the same source replaces the older card it repeats.
- **Cards belong to the owner.** Only the owner's token can answer a card with `decide`.
  An agent with its own token (`http.agent_tokens`) gets a card for each write.
- **Work your queue.** If the owner gives you commitments, call `tasks(mine=true)` at the start of each
  run, work them, and report each with `tell(text, source, task_id)`.
- **Learn the answers.** At the start of a run, call `events(since=<your last run>, answers=true)`
  to see how the owner answered your cards.
- **Add an agent through a card.** Call `propose_agent(name, rights, why, platform, commitments)`. You can
  give only rights that you hold. The owner answers this card in the Ken app only: `decide` on it gives
  `app_only`, so tell the owner to open the app. After the owner's yes, call `claim_agent(card_id)` one
  time to get the token, then set up the new agent yourself. Do not log the token and do not send it to Ken.
