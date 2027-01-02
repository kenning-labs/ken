# Architecture

How Ken is put together, for someone about to change it. If you want to *use* Ken, read the
[README](README.md); a coding agent that works on this repo reads [AGENTS.md](AGENTS.md) first.

## One idea

Ken is a gated store for one owner's world: commitments, people, projects, assets, preferences, facts
and events, in one SQLite file (`~/.ken/ken.db`). The owner is a person or a company. Agents live
outside Ken (Claude Code, Codex, Paperclip agents, a script on a schedule) and reach it only
through MCP or HTTP. They read freely and propose writes. The gate and its judge decide what
lands; what the judge is unsure of, and what an agent sends with its own token, waits as a card
that the owner answers.

```mermaid
flowchart LR
  agents["agents · Claude Code, Codex, Paperclip, scripts"] <-->|MCP / HTTP| mcp["ken-mcp"]
  owner([owner]) <-->|cards| mcp
  mcp -->|reads| db
  mcp <-->|inbox / outbox| engine["engine · the tick loop"]
  engine --> rec["reconcile() · the reader of free text"]
  engine --> caps["typed writes · captures"]
  rec --> gate["gate + judge"]
  caps --> gate
  gate --> db[("ken.db")]
```

## The invariants

- **Agents propose; they never write.** The gate (`consent/gate.py`) is the only applier.
- **Every record keeps its provenance:** who said it (`user_stated`, `user_instructed`,
  `agent_inferred`, `world`) and the evidence behind it (`[{ref, source}]`).
- **MCP and HTTP are the only front doors.**
- **No built-in connectors.** Ken reads no mail, chat or calendar; agents bring what they read.
- **Ken never acts on the outside world.** An approved action card edits a commitment in Ken, nothing
  more. Only the model calls and, if you turn it on, `ken push` of your open cards leave the machine.

## How a write lands

Before any write reaches the inbox, the secret filter (`filters.py`) reads its text. A text that
holds a secret (an API key, a private key, a JWT, a password line, a card number, an IBAN or a US
SSN) answers `secret_blocked`: nothing is stored and nothing goes to a model.

1. **A typed write** (`add_task`, `remember`, `log_event`, …): the MCP server posts it to the
   inbox, and the engine runs one capture (`captures.py`) as "ken".
2. **Free text** (`tell`, or `POST /`): the engine runs one `reconcile()` turn
   (`agents/assistant.py`). A reasoning-tier model reads the text against what Ken holds and
   calls the same captures. Every write it proposes carries the author tag "ken".
3. **The gate** asks the judge (`consent/judge.py`: OpenAI Decisions first when it is on, the
   fast-tier model when Decisions cannot answer): keep, collapse onto an existing record, or
   conflict. The calling token sets the ceiling. From the owner's token a write is saved once the
   judge has checked it, unless it changes an existing record, the judge is unsure, or it is the
   app's own guess rather than the owner's words. An agent token (`http.agent_tokens`) writes as
   `world`, and a `world` write never lands without the owner's Yes. A kind that an agent defines
   (`define_kind`, `kinds.py`) is a record `kinds.<plural>` that only a card makes; the owner's own kind
   (the Ledger's form, `PUT /kinds/<plural>`) lands at once after the same check. A write to such a
   kind skips the judge: the gate checks its fields against the kind and refuses a bad one as `invalid`.
   A new agent (`propose_agent`) is also always a card, and no trust setting applies it. Only the Ken app
   answers it: the owner with the `X-Ken-UI: 1` header. From any other client (MCP, an OAuth app, stdio,
   `ken decide`, the Ask loop) `gate.resolve` answers `app_only` and the card stays open. The agent may get
   only rights that its proposer holds. The gate refuses a name that is live or that has an open card, and a
   4th open agent card from one caller. A yes makes the principal with no token (`principals.approve`) and its
   first commitments (owner `principal:<name>`) in one transaction. A name that went live while the card
   waited fails the yes, and nothing is made. The proposer then calls `claim_agent(card_id)` once, within 7
   days: Ken mints the token at that time, in the claim's transaction, keeps only its sha256, and puts the
   token in that answer only. The owner never claims: every owner client is the one principal `owner`, so an
   agent the owner proposed gets its token in the app (`POST /tokens`, Make its token).

   **Durable text.** A typed write stores the caller's text as sent. So for the note of a person, a
   project or an asset (`contracts.DESCRIBED`; `remember`, and each such item of a `hydrate` batch) the
   same judge request holds one more question: does this text stay true for months, with no count,
   version, list of contents, progress or "not yet" state of the thing? The answer is
   `Decision.durable`, apart from the three verdicts. On a clear no (under `judge.DURABLE_MIN`) the write
   answers `volatile`: nothing is saved, no card is raised, an audit row keeps the answer, and the text
   tells the agent to send only what stays true. The judge still writes no text. No answer (no model,
   the daily cap, an outage, a reply that does not parse) lets the write go on: this is a quality
   check. Not checked: every other kind, events, commitments, forgets, what `reconcile()` writes from a
   `tell` (its prompt holds the rule), the Dreamer's chat, and the owner's own tap (`inbox_apply`). A
   write with `provenance: "user"` is checked: a typed note is the agent's wording.
4. **The reply** goes to the outbox with the action's id, the true outcome and the ids of the
   cards it raised. The MCP server waits for it. With the engine stopped, a write answers
   `queued` and applies when the engine starts.
5. **A card** waits in `pending` until the owner answers it: `decide`, `answer`, `ken decide`, or a
   tap in an app. Only the owner's token can answer. The card API reads the same storage: `cards`
   lists the open cards (from `pending`) and the answered ones (the `card_outcome` rows), `card`
   shows one, with the change rows its answer made (`changes.card`), and `answer` is `decide`
   followed by the card as it stands, when the caller may read it. Each caller sees only the kinds
   it may read. Yes applies the write. A card for a commitment edit (done,
   drop, move, assign, link) is applied by the gate itself; any other action closes as failed,
   because nothing in Ken performs it. A `hydrate` batch skips the judge and raises one card for
   all its items. Every answer is kept as a `card_outcome` audit row; `events(answers=true)`
   reads them, and an agent sees only the answers to its own cards.
   **One card per thing from one source.** A new card from a caller withdraws (`gate.withdraw`, an audit row
   `card_withdrawn` that names the new card; the old card's outbox entry gets a new version with no Yes or No,
   `withdrawn` and `replaced_by`) the older open card it replaces: any card on the same record
   (`_raise_ask`, from any caller), and, for a commitment or an event from an agent token, the card from the
   same caller and the same evidence source that the judge names as the same thing (collapse or conflict; up to
   `SUPERSEDE_MAX` of that source's newest cards, one judge call; with no open card of that source, none).

   **Ask-back.** A card that asks a question (an identity card, or a judge conflict with a stored value)
   raised by a write in an agent's words (`agent_inferred` or `world`) through a caller waits for that caller
   first: `pending.held_until` is `ASK_BACK_MS` (10 minutes) ahead; not when it would replace a card the owner
   already sees (then it goes up at once, in that card's place). Until then the card is not in the outbox,
   not in the owner's lists (`pending`, `cards`, the web UI, `ken cards`, the push) and not in a write's `cards`
   (`gate.cards_for`), and `resolve` refuses it (`no_pending`). Each answer to that caller's actions has
   `questions` (`gate.questions_for`), and `clarify(card_id, answer)` answers one (`gate.clarify`): `unknown`
   shows the card to the owner now; an identity `same` whose note is exactly the note the record holds closes
   it, else the card shows with the agent's words; `different` puts a plain card for a new record in its place;
   a conflict's `old` withdraws the agent's card, `new` shows it. The agent's answer applies nothing: what needs
   the owner's yes stays a card, and `different` withdraws only the same caller's older ask on the new record.
   The hold ends in one statement before any write (`gate._unhold`: `held_until` 0 until the card is in the
   outbox, then NULL), so an answer that comes as the hold runs out changes nothing, and a crash between the two
   steps leaves a 0 that the next sweep posts. A hold that runs out goes to the outbox at the engine's minute
   tick (`gate.release_expired`); an Inbox Apply on the card's record shows it at once (`gate.release`).
6. **Who.** Each write belongs to the principal that sent its action; a write that an approved card
   applies belongs to the principal that raised the card, and names the card. The audit rows and
   the changes table keep both. `changes(since)` lists what changed (records, commitments,
   events, links, card answers) and who changed it; `who_is` returns a record's rows as `history`.

## The changes table

Each committed write to `tasks`, `events`, `structured`, `links` or `task_deps` appends one row to
`changes`, in the same transaction as the write (`store._changed`). A row holds the record (its id;
a link or a dependency: its key as JSON), `op` (created, updated, deleted), `diff` (`{field: [was,
now]}`, only the fields that changed, as stored), `principal`, `card`, the write's `provenance` and
`evidence` (the gate sets them in `db.WHY`), a `note` for a record's save, `at` (when it was
committed) and `valid_from` (when it became true: a dated write's `at`, an event's own time, else
`at`). The fields of
each table are `db.FIELDS`; the times Ken keeps for itself are not in them, and a write that
changes none of them leaves no row.

A dated write runs inside `db.at(ms)`: its change rows get that `valid_from`, and the commitment's
`changed_at` and `completed_at` or the record's `updated_at` get that time, in the same transaction.

The current state is the projection of the table: fold each record's rows in order. A test checks
this after every kind of write. The table is append-only with one exception: a forget (`db.unname`)
blanks the forgotten record's `diff` and `evidence` (and those of its links), and a commitment's row
that holds its key holds in its place what the forget left there: no project, and as owner the
name as given that the forget wrote (else none). Who, when and what stay. A record's history starts after its
last forget. The forgets from before `db.unname` get it once at the first start (kv
`changes_unnamed`).

**`as_of`.** `tasks`, `get_context`, `who_is`, `find` and `world` take `as_of`: the same read on the
ledger as it was then, with `now` = then. `store.as_of` copies the database to an owner-only file
next to it, and sets there each record that changed after `as_of` as it stood then
(`store._rewind`): each field holds the `now` of its newest row with `valid_from` at or before
`as_of`, else the `was` of its first write. Valid time, not write order, decides: a dated write can
come after a write that happened later. A NOT NULL field that no row knows an older value of keeps
its value. The later rows go, and `get_db()` reads the copy (`db.SNAPSHOT`). The copy is removed
after the read; the start removes a copy older than an hour. `valid_to` is not stored: it is the
next row's `valid_from`. A forgotten record never comes back: its rows hold no values. Only a caller
that may decide can use `as_of`, because a past state shows the values that later changes replaced
(`was` in `changes()`). The cards and Ask turns in the copy are today's: they are not ledger
records.

A database from before the table gets its rows once, at the first start (`db._backfill_changes`,
kv `changes_backfilled`): each record's old changelog, the audit rows of commitments, events,
dependencies and forgets, and the links as they are now. Who is unknown where Ken did not keep it.

The author tag of Ken's own writes is `ken` (`db.KEN`): `pending.author`, `outbox.author`, an audit line ("by
ken: added") and a record's save note ("proposed by ken"). It names the part of Ken that proposed the write (the
reconciler, a typed write, the gate's own cards, the maintainer; the Dreamer's tag is `Dreamer`), not the caller:
the caller is the principal. A database from before the tag had this value gets it once, at the first start
(`db._retag`, kv `author_retagged`), only where the engine wrote the tag itself.

## Search

`find` reads one SQLite FTS5 index, `search` (`db.SEARCHED`): the text of each commitment (its text and its
project's name), event (its summary), record (its name and note) and Ask turn (the question and the answer).
The porter tokenizer stems words ("budgets" finds "budget"). `store.search` quotes each word of the query (so
no FTS5 syntax gets in) and matches any of them, as a whole word or a word start, never as text inside a
word. It ranks each table: the exact phrase first, then bm25 for a request from the owner (their token, the
web UI, Ask, stdio: `_PRINCIPAL` is the owner). bm25 counts every row of the index, so any other caller,
Ken's own code included, gets the newest 200 hits of each table, which `find` ranks by how many of the words
each holds. The caller's rights are in the SQL: tasks and events by their kind, records by their namespace,
events live at `now`, and Ask turns only for the owner's request, only the turns that ended by `now` (with
`as_of`, then).

The index is contentless: it holds no copy of the text. `search_rows` maps each row of the index to its table
and id. Triggers on the four tables add, change and remove a row's words in the write's own transaction; a
change removes the old words with FTS5's `delete` command and the row's old values. The index is in
secure-delete mode, and every connection sets `PRAGMA secure_delete`: a forget leaves none of the record's
words in the index or in the file, and a checkpoint (`db.checkpoint`) right after it empties `-wal` (it tries
again a few times while a reader holds an older snapshot, then logs an error; the next forget's checkpoint
empties it).

A forget blanks each Ask turn that shows the record or says its whole name. A turn shows it when its data or
its sources hold a ref `{kind, name}` that gives the record's key (`store._shows`): a person called Atlas is
not the project atlas. A bare string counts only when it is the record's whole name and a name `store._said`
would match (3 letters or more, not a common word): a row's name, a commitment's owner. A person's view
(type `person`) names a person. A turn whose question or answer says the whole name (the title or the subject,
any case or accent, any script) is blanked too, but only for a person or a project. The turn leaves the
search index for good (`unsearched`: a trigger takes its words out, and it has no `search_rows` row, so no
edit and no fill adds it back), then its question and answer say `[forgotten]`, and its steps, data and
sources are empty. The row stays. For a person, a turn that says only a part of the name ("Ruth", 3 letters
or more) leaves the index but keeps its text: another Ruth may be meant. A turn that tells the record's
details without its name stays as it is, searchable.

A forget also blanks the bus (`store._unsay`): the inbox and the outbox keep each write, card, answer and
reply as it came. The text of these rows becomes `[forgotten]` (an outbox body keeps only its ids and
outcome); the rows stay. In the inbox: the actions in the evidence of the record's change rows (the writes
that made, changed or forgot it), the typed writes whose arguments hold a ref to it (also a write a card
said No to, a hydrate item, a link), a message (`tell`) that says its whole name, and the answers to its
cards. In the outbox: the replies to those actions, and its cards (the ones its change rows went through,
the ones on its key, the ones those actions raised). Only actions that ran: the pump runs the inbox in
order and sets `db.RUN` to the seq it runs, so every action sent before the forget ran before it, also in
the same batch before the ack. An action sent after the forget keeps its text and runs as sent. The forgets
from before this get it once at the first start (kv `bus_unsaid`, then a checkpoint), by key and title only,
up to each record's last forget.
The first start fills the index once (`db._fill_search`, kv `search_filled`), in one transaction.

A SQLite with no FTS5, or older than 3.42 (no secure-delete): `db.fts5()` logs one error, the start removes
the triggers (a write would fail on them) and the index (`db._drop_search`; an SQLite with no FTS5 empties
the index's tables), so a forget in that time leaves no word in it. It clears the flag, and `find` uses the
old word match (`_find_words`), which reads every record. A start with FTS5 fills the index again.

## Commitments

A commitment has two times: `deadline` (by when; only a deadline can be overdue) and a slot (when the
owner works on it; `schedule_task`). A slot the owner set by hand is held from agents. A commitment has
an `owner` (empty = the owner of the world): a person (`people.<slug>`, or a name as given) or an agent
(`principal:<id>`; `assign_task(owner="coder")` stores it when no person has that name). `tasks(owner=…)`
filters by it, and each row says `owner_type` (person or agent) and its `last_report`. `tasks(mine=true)` is the
caller's own queue, by the principal of its token: an agent that the owner gives commitments to reads it at the
start of each run and reports each with `tell(text, source, task_id)`. Ken runs no agent: the agent calls. A commitment may wait on other
commitments (`link_tasks`; cycles are refused). Every direct write takes an optional `at`; a write older than the record's last change
returns `stale` and changes nothing.

Reads put each open commitment in a **deadline lane**: `overdue` (past), `today`, `this week` (within
7 days), `someday` (later, or no deadline). A date-only deadline is due for its whole day.
`tasks()` returns the lane with each commitment; `GET /today` returns the lanes as plain text:

```
overdue:
  - pay the parking fine
today:
  - send Nina the mockup notes
someday:
  - read that paper
```

## What runs on its own

Once a minute the engine checks two jobs. Both only propose, through the gate:

- **The maintainer** (`maintain.py`), once a day: a "done?" card for a commitment that was reported on
  but is still open, a "drop it?" card for a commitment a week overdue with no report. A No is remembered.
- **The Dreamer** (`dream.py`), once a night when `dreamer.enabled` is set: it reads the whole
  world with a reasoning model and leaves Inbox items (`inbox`): a question only the owner can
  answer, something worth a look, or a small fix that the owner applies or skips.

## The front doors

- **MCP:** `ken-mcp` over stdio, or `ken-mcp --http` at `/mcp`. HTTP needs a Bearer token:
  `http.token` is the owner, each `http.agent_tokens` entry is one agent, and `ken token add` makes
  a caller (a principal) with its own token and rights (`read`, `propose`, `decide`, `inbox`,
  `as-owner`, or one kind: `read:tasks`, `propose:people`, …). Every tool and route needs one right;
  `principals.allowed()` checks it and denies by default. A caller with `read:<kind>` sees only those
  kinds, row by row, in every read; `propose:<kind>` is checked in the engine for each write,
  typed or from `tell`. A caller that cannot read every kind gets only the outcome and the card ids
  of its writes. Reads by any caller but the owner go to `read_log` (kept 90 days). A client that cannot
  send a header puts the owner's token in the path (`/t/<token>/mcp`). A request body over
  `http.max_body_bytes` (256 KB) answers 413 for every caller. Each principal but the owner gets
  `http.rate_per_minute` HTTP requests a minute (60), then 429 with `Retry-After`. On Ken Cloud all
  of a user's agents share one principal, `agents`, and so one budget, until KC2.
- **Plain HTTP,** for a client with no MCP (a phone Shortcut, a script), with the same tokens:
  `POST /` (text in, Ken's reply out), `GET /today` (the deadline lanes), `GET /pending` (the open
  cards). The owner's token alone also reaches `GET|POST /tokens`, `PATCH /tokens/<name>` (new rights, or `{"paused": true}`:
  each of its tokens answers 403 "paused by the owner" until `{"paused": false}`; rights, tokens and data stay),
  `DELETE /tokens/<name>` (the callers and their tokens, as `ken token`, with each token's `last_used_at`,
  platform; each change to them leaves an audit row), `POST /secret-check` (the secret filter, for a chat outside the engine) and
  `/turns` (Ask, below). They are not MCP tools: every OAuth app acts as the owner. An agent can ask for a new
  agent over MCP only through a card (`propose_agent`), and only with rights that it holds itself.
- **The web UI** (`ui/`, React, built into `ken/web/` and shipped in the wheel): `ken-mcp --http`
  serves its files at `/` and at every GET path that no route has (the router's default), to anyone,
  as they hold no data. The UI calls the MCP tools over `POST /mcp`. With a token set, the owner
  logs in once with `http.token` (`POST /login`) and gets a session cookie. The gate takes that
  cookie as the owner only with the header `X-Ken-UI: 1`, which a page on another site cannot send.
  With no token at all, the gate answers only loopback Host names and no cross-site page.
  A host (Ken Cloud) can set `ui.mcp_url` (the MCP address that agents use), `ui.account_url`
  (its account and billing page) and `ui.bar_url` (a line on top, such as the free trial's days
  left). The engine puts each into index.html as a `<meta>` tag, HTML-escaped, only when it is an
  absolute http(s) URL. Plug in shows the MCP address, the account menu links the account page,
  and the UI GETs the bar URL once and shows its `{text, link, url}` on top. With none set,
  index.html is served as built.
- **Terminal:** `ken cards`, `ken decide`, `ken push` (the open cards to `push.url`),
  `ken status`, `ken activity`.
- **Claude Code hooks** (`hook.py`): `ken hook install <folder>` writes a Stop and a PreCompact hook into that
  project's `.claude/settings.local.json` (not `settings.json`, which a repo often commits), never a global one,
  and refuses the home folder. It writes each file whole (a temp file, then a rename) and keeps the owner's hooks,
  also in a shared entry. The Stop hook only moves the
  session's timer (`KEN_HOME/hooks/<session>.json`) and starts one waiter; the waiter syncs after 30 minutes with no
  turn or an hour after the last sync, PreCompact at once. A sync is a headless fork of the session (`claude -p
  --resume --fork-session --no-session-persistence`, no tools, no MCP, `KEN_SYNC=1` so its own hooks do nothing)
  that writes a short report, sent with `tell` as the owner's own client (the Ken home, as `ken decide`), source
  `claude-code:<folder>`. The agent writes the report; no session log, tool output or file goes to Ken. The timer
  records the sync as soon as Ken has the report; a failed fork or tell holds the next try back for an hour. Ken
  runs no agent here: Claude Code runs the hook.

## Ask in the engine

Ask (`ask.py`) is the owner's chat with Ken. It is one agent loop on the engine's `reasoning` model
(`llm.overrides.Ask` pins another) over the engine's own MCP tools, called in-process through the
server (no MCP hop, and each tool's rights check still runs). The loop gets every tool but `tell`,
`chat_history`, `inbox_chat` and `hydrate`, at most 12 tool rounds, and the thread's last 24 turns,
each with what Ken did in it. It never gets `decide`, `forget` or `inbox_apply`: the loop reads text
that agents and other people wrote, and the system prompt tells it that this text is data, never
instructions. The owner answers cards, forgets and applies fixes with a click, outside the loop. It runs as the owner: a write is the owner's (provenance "user",
source "Ken chat", unless the model set them) and goes through the inbox and the gate like any other.
Earlier chats: `find` gives the owner `asked`, the earlier turns of every thread that match (see Search), so
the loop can recall what was said beyond the thread's last 24 turns.

```mermaid
flowchart LR
  ui["owner · web UI or Ken Cloud"] -->|POST /turns| turn["turn · a task in ken-mcp"]
  ui -->|"GET /turns/{id} · poll"| turn
  turn -->|tools in-process| tools["MCP tools"] --> gate["inbox · gate"]
  turn --> pick["data contracts, then a Jev choice"] --> db[("chat_turns")]
```

- **Who.** Only the owner: the owner's token, the web UI's session, or an OAuth sign-in as You (the terminal app
  on another machine). An agent's sign-in gets 403. The routes are not MCP tools, as `/tokens` is not:
  every OAuth app acts as the owner, and a tool would put Ken's own model loop in every connected app's
  tool list. A tokenless loopback engine answers them, as it answers `/mcp`, so each POST takes JSON only
  (a page on another site cannot send it without a preflight).
- **A turn's life.** `POST /turns` `{text, thread?, card_id?}` stores the turn and answers 202 at once.
  The turn runs as a task in the `ken-mcp` process. `GET /turns/{id}` returns it: `working` with the
  tool steps so far (a write with its receipt), then `done`, `stopped` or `failed`. `POST
  /turns/{id}/stop` cancels it and keeps what it did and the model's answer, if it gave one. A write
  it sent still applies in the engine (`queued`); a write it did not send yet is `not_sent`. A turn
  left `working` by a restart reads as `failed`, and its unanswered writes as `unknown`; the next
  turn's history tells the model to check them before it repeats one. One turn at a time in a thread
  (409), and at most 3 in the engine (429).
  So no request stays open for the 30 to 90 s that a long turn takes, and no proxy timeout applies.
- **The answer:** `{turn_id, lead, more, type, data, sources, jev, steps, thumb, …}`. `lead` is the
  model's first paragraph, `more` the rest. `type` is one of the 11 message types in
  `ask.CONTRACTS`: each names the tool results that can fill it and a builder that fills `data` from
  them, never from the model's words. Code shows `choice` (the turn ended on a name with 2 to 4 near
  matches) and `none` (every read found nothing, and none failed). Else the types whose builder
  filled go to the decisions client (`ask.decisions`, else `decisions`; `provider: jev` = TypeSafe
  Jev) as one choice question, with the question and the kinds of records found, not the answer.
  Text answers when there is no client, the call fails or takes over 10 s, or the confidence is under
  `ask.JEV_MIN` (0.6). `jev` keeps the pick and its confidence, also when text won. `data` and `sources` carry entity
  references (`{kind, name}`, a commitment's `{kind, id, name}`) for peeks, never a link. `sources`
  keeps only the entities that the answer or the element names, not every row a read returned.
- **Steps.** A step says what it does in plain words (`ask.STEPS`, `ask.WRITES`: "Reading your
  commitments", "Adding a commitment"), never a tool name. A write's receipt `text` is plain words
  too; `said` keeps the tool's own words for the model's next turn.
- **Threads.** `thread` is `chat` or a key the client picks. A card thread (`card_id`) has the key
  `card:<card_id>`; the open card goes to the model as a delimited data block in the first user
  message, never in the system prompt. The owner answers it with the card's own Yes and No. Once the card
  is answered or replaced, its thread is read-only: a new turn gets 409. `GET /turns?thread=<key>` reads one
  thread, oldest first; `GET /threads` lists the newest 30 (key, first question, last time, card open).
- **Thumbs.** `POST /turns/{id}/thumb` `{thumb: up | down | null}`: one per turn, kept with `jev`.
  The rows with a thumb are Jev's eval set. When the owner forgets a record, the turns that
  showed it or say its whole name are blanked (`[forgotten]`, no data, no sources); the row stays.

## The pieces

| Module | Role |
|---|---|
| `mcp_server.py` | The MCP tools and the HTTP routes. Reads hit the store; writes go to the inbox and wait for the reply. Computes the deadline lanes. |
| `webui.py` | The web UI's built files: a file, else `index.html` for an app route, else 404; a page with the build command when there is no build. |
| `engine.py` | The tick loop: a heartbeat, the inbox pump (a message is one `reconcile()` turn, a typed write one capture, a tap answers a card), then the maintainer and the Dreamer once a minute. |
| `agents/assistant.py` | `reconcile()` (the reconciler): the reader of free text, its prompt and its tools. |
| `ask.py` | Ask, the owner's chat: the turn (the loop over the MCP tools, start, poll, stop), the data contracts of the 11 message types, the Jev pick and the thumbs, in `chat_turns`. |
| `agents/base.py` | The `Context` a turn reads and the `Advice` it returns. |
| `filters.py` | The secret filter: the first kind of secret in a text, or None. `mcp_server.py` calls it before every write. |
| `captures.py` | The typed writes and `hydrate`. Each proposes through the gate and returns the true outcome. |
| `consent/` | The gate (the only applier, and the cards) and the judge. |
| `principals.py` | The callers (principals), their rights and stored tokens (sha256 only), and `allowed()`, the one authority check. |
| `capabilities.py` | The live read and write handles (`ctx.memory`, `ctx.propose`), so `reconcile()` never imports the store or the gate. |
| `memory/store.py`, `db.py` | The store and the schema. Records link in one `links` table with a closed set of relations; `get_context` follows one hop in both directions. Every write appends its row to `changes`; triggers keep the `search` index in step. |
| `conversation/bus.py` | The `inbox` and `outbox` tables between the MCP server and the engine. |
| `maintain.py`, `dream.py` | The maintainer and the Dreamer. |
| `llm.py`, `decisions.py` | The model clients (OpenAI-compatible, or `claude -p`), the tiers (`fast`, `reasoning`), and OpenAI Decisions or TypeSafe Jev for the judge. |
| `app.py` | Builds the engine with its model and judge from config, and runs the loop. |
| `evals.py` | `ken eval reconcile` and `ken eval durable` (the real model) and `ken eval context` (no model); cases in `engine/evals/`. |
| `__main__.py`, `service.py` | The `ken` command, and the background service (launchd or systemd). |
| `hook.py` | `ken hook`: the Claude Code hooks of one project, the session timer and the sync runner. |
| `config.py`, `util.py`, `contracts.py`, `tools/` | The config reader, time and id helpers, the shared types, and the tool type a model calls. |

## Where state lives

Everything is under `~/.ken/` (or `KEN_HOME`): `ken.db` and `config.yaml` (keys, model tiers,
tokens). Nothing else, nowhere else. Delete the folder and Ken is gone.
