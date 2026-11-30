# Architecture

How Ken is put together, for someone about to change it. If you want to *use* Ken, read the
[README](README.md); a coding agent that works on this repo reads [AGENTS.md](AGENTS.md) first.
This is the map of the machine itself.

## One idea

The engine is one process looping over one **SQLite bus** (`~/.ken/ken.db`). Everything comes in
through the MCP server (`ken-mcp`, stdio or HTTP), the only front door: a typed write is one
capture, a free-text `tell` is one `reconcile()` turn by kip. Both propose through the consent
gate, the single applier. Agents run outside, as MCP clients. There is no queue and no second
store — the file *is* the system.

```mermaid
flowchart LR
  you([you]) <--> iface["the MCP server · ken-mcp"]
  host["agents · Claude Code, Codex, scripts"] <-->|MCP| iface
  iface <-->|inbox / outbox| engine["engine · the tick loop"]
  engine --> kip["reconcile() · kip"]
  engine --> caps["typed writes · captures"]
  kip -->|Proposal| gate["consent gate"]
  caps -->|Proposal| gate
  gate --> bus[("SQLite bus · ~/.ken/ken.db")]
```

## The pieces

| Module | Role |
|---|---|
| `engine.py` | The tick loop. Each tick: pump the inbox (a message is one `reconcile()` turn by kip, a typed write one capture, a tap answers a card) → once a minute, the Today panel (every 15 minutes), the maintainer and the Dreamer. |
| `db.py` | The bus: schema + access. `configure()` sets the home (`~/.ken`, or `KEN_HOME`). |
| `contracts.py` | The shared vocabulary: `Task`, `Event`, `StructuredEntry`, `Provenance`, and the interface seam (`Renderable`, `Action`). |
| `agents/` | Kip (`assistant.py`): `reconcile()`, a plain function that reads a `tell` report or a `POST /` message and proposes its writes, authored "kip". `base.py`: the `Context` a turn reads and the `Advice` it returns. `assistant_view.py`: the Today panel's lanes. |
| `consent/` | The write path. An agent's `Proposal` is judged by the gate (`gate.py`) — keep / collapse / conflict — before it becomes a task, event, or belief. An `act:` proposal always cards and never writes; on Yes the gate performs a task verb itself (any other verb has nothing to perform it and closes undone). A `batch:` proposal (hydrate) skips the judge and cards once; on Yes the gate applies keep / edit / drop per item in one transaction. |
| `captures.py` | The typed writes (add/complete/discard/reschedule/schedule/assign/link task, log event, remember, forget) plus `hydrate` — one module, two callers (kip's tool loop and the MCP tools). Each proposes through the gate and returns the TRUE outcome. A hydrate batch into an empty namespace skips the judge and raises one card. |
| `maintain.py` | The maintainer: what the engine does while nobody is talking to it. Two daily passes, each a card: "done?" on a task reported on but still open, "still real?" on a task a week overdue. A No is remembered. One audit row per pass. Events carry an `until`: past it they leave reads, never the table. |
| `evals.py` | `ken eval reconcile` (real tiers) and `ken eval context` (deterministic); cases in `engine/evals/*.jsonl`. |
| `mcp_server.py` | The MCP server: reads hit the store; every write posts to the inbox and waits for the engine's reply, with the ids of the cards it raised. |
| `tools/` | Tools an agent calls mid-reasoning (deterministic reads of our own memory). |
| `capabilities.py` | Builds the live read and write handles (`ctx.memory`, `ctx.propose`), so `reconcile()` never imports the store or gate. |
| `memory/` | Read models over the bus — the slice preload and the live reader. Records link to each other in one table (`links`: src, dst, a closed `rel` list); `get_context` follows exactly one hop, both directions. Not a graph. |
| `llm.py` | The model client + tier→model mapping (`fast` / `reasoning`), OpenAI-compatible. |
| `conversation/` | The message bus seam (`inbox`/`outbox`) between an interface and the engine. |
| `rank.py` | An optional ranker (OpenAI Decisions): one calibrated score per item, for the Today panel's lanes. |
| `app.py` | Wiring: builds the engine with its own `llm` (for `reconcile()`), `judge` and `rank`, and runs the loop. |
| `config.py`, `util.py` | The `~/.ken/config.yaml` reader; time/id helpers. |

**Task state.** A task has an `owner` (empty = the user, else a `people.<slug>` record or the
name as given; `assign_task` moves it) and may wait on other tasks (`link_tasks`, table
`task_deps`; rows carry `depends_on` and `blocked` while one is open; cycles are refused).
`tasks(status=open|done|dropped|all)` and `events(since, until)` read history without a word
search. `events(answers=true)` adds the user's answers to cards in the window, read from the gate's
`card_outcome` audit rows. A card keeps `raised_by`, the channel of the call that first raised it:
set once, carried to a card asked again, never moved by a second caller repeating it. So an agent
token sees only the answers to its own cards (`pending` still lists every open card to every token). The answer is `yes`, `no`, or `not_same` (No on a "same record?"
card, which asks again as new); a batch answer adds its kept/dropped/held counts, and an action
is answered once, when it is done. It is the resume step of an always-on agent: on its next run it
asks what the user decided since its last run, instead of guessing from what disappeared. Every direct write takes an optional `at` = when the change happened; a task keeps
`changed_at` (a record its `updated_at`), and a write whose `at` is older returns `stale` and
changes nothing, so a late, old update never wins.

## The two invariants

- **Agents advise; they never write.** The only write path is a `Proposal` through the consent
  gate. This is what keeps a bad or hostile agent from silently corrupting memory.
- **Nothing is believed without provenance.** Content another person wrote (a Slack message)
  is `WORLD` and always cards; the user's own words fast-track. The one execution Ken does,
  an `act:`, happens only after a tap, in the proposing agent's own code.

## The interface seam

The engine is interface-agnostic. It talks to a front end only through the `inbox`/`outbox`
tables on the bus:

- **MCP** (`mcp_server.py`) — `ken-mcp`, stdio or HTTP. Reads hit the store; every write posts to the
  inbox and waits for the engine's reply. Consent cards ride back to the calling agent.
- **Terminal** — `ken cards` / `ken decide` answer a card without any client.
- **Push** — `ken push` (from a 09:00 scheduler) or `GET /pending` delivers the open cards as one short message; a Claude routine can call `pending()` the same way. The engine itself never pushes.
- **Headless HTTP** — the engine runs with no terminal; any host can drive it over a generic HTTP
  interface (`ken-mcp --http`, `POST /`) that writes to the inbox and reads the reply from the outbox.
  Same engine, different front.

This is why the codebase never names a specific deployment: a new interface is just another
reader of the outbox and writer of the inbox. The MCP server (`ken/mcp_server.py`) is the worked example: it posts text to the inbox and
waits for the reply, running no engine of its own.

## Outside agents

No agent runs inside the engine. Any MCP client is an agent: Claude Code, Codex,
Hermes, a script on a schedule. It reads and writes Ken through the MCP server. An agent that
uses its own agent token (`http.agent_tokens`) raises a card for every write, so the user decides.

## Where state lives

Everything is under `~/.ken/` (override with `KEN_HOME`): `ken.db` (the bus), `config.yaml`
(keys, model tiers, HTTP tokens). Nothing
else, nowhere else. Delete the directory and Ken is gone without a trace.
