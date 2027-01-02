# Ken reference

The detail behind the [README](../README.md): when Ken calls a model, the models you can use, the
MCP tools, the HTTP routes, Ask, and cards in the terminal. To install, see the README. How Ken works
inside is in [ARCHITECTURE.md](../ARCHITECTURE.md).

## When Ken calls a model

The agent that calls Ken does most of the work: it reads your mail or your code, decides what
matters, and sends Ken structured updates. Ken itself calls a model for a few jobs:

| Job | Model (OpenAI default) |
|---|---|
| Decide whether a write is new, a duplicate or a conflict, and whether a description stays true | [OpenAI Decisions API](https://developers.openai.com/api/docs/guides/decisions) (`gpt-6-luna`) |
| Judge a write when Decisions cannot | `gpt-5.6-luna` |
| Turn a free-text report (`tell`) into the right writes | `gpt-5.6-terra` |
| Answer you in Ask (your chat with Ken), with Ken's own tools | `gpt-5.6-terra` |
| Pick how an Ask answer shows (a table, a card, a list) | Decisions or Jev (see [Ask](#ask-your-chat-with-ken)); text when neither is on |

| You have | What Ken does |
|---|---|
| An OpenAI key | everything above; most calls cost a fraction of a cent, a `tell` report more |
| A Claude Code login | the same jobs through `claude -p`; Decisions is off |
| No model | stores what agents send with no duplicate or conflict check, and cannot read `tell` reports; agent-token writes still become cards |

Turn Decisions off with `decisions: {enabled: false}`; other models are under [Models](#models).

## Models

All settings sit under `llm:` in `~/.ken/config.yaml`.

| Setup | Under `llm:` |
|---|---|
| OpenAI (default) | `api_key: sk-...` |
| Any OpenAI-compatible API | `base_url: https://.../v1`, `api_key: ...`, `tiers: {fast: <model>, reasoning: <model>}` |
| Local model (Ollama) | `base_url: http://localhost:11434/v1`, `api_key: ollama`, `api_style: chat`, `tiers: {fast: llama3.1}` |
| Your Claude Code login | `provider: claude-code` (default tiers `sonnet` and `opus`) |

`api_style: chat` is for a server with no `/v1/responses` endpoint. The Claude Code provider runs
`claude -p` for each call, so answers take a few seconds longer. Use it on your own machine or your
own household server, not for a public service. `daily_cap` (default 1000, 0 = no cap) is the most
model calls a local day: over it, Ken works as with no model until midnight. More options are in
[engine/config.example.yaml](../engine/config.example.yaml).

## The MCP tools

| Tool | What it does |
|---|---|
| `tasks`, `get_context` | open (or closed) commitments, each in a deadline lane (overdue, today, this week, someday; a deadline that is a date alone is due all that day; with `status=all`, who changed each last; each with its last report; `mine=true`: only the caller's own, the commitments you gave to that agent); everything that matters for one commitment, with the evidence for each item |
| `who_is`, `find`, `world`, `events` | one record of any kind, or of one `kind` (with its history: who changed it, when), a full-text search (whole words in any form, and word starts; for you, rare words first and your earlier Ask chats), your whole world (each row with who changed it last; each decision and preference with what it affects), what happened in a date range (with `answers=true`, also your yes/no on cards; an agent sees only the answers to its own cards) |
| `changes`, `reads` | what changed in Ken in a time window (default: today) and who changed it: you, an agent or Ken, with the card it went through, and counts by kind, hour, who and answer; who read Ken (the owner's view) |
| `add_task`, `complete_task`, `discard_task`, `reschedule_task`, `schedule_task` | commitment writes |
| `assign_task`, `link_tasks` | who does a commitment (a person, or an agent by its token name); which commitment waits on which |
| `log_event`, `remember`, `forget` | events, people, projects, preferences, facts, decisions (a decision or a preference can name what it `affects`); a record of a kind an agent defined takes `fields`, which the gate checks against the kind |
| `define_kind` | propose a new kind of record with typed fields (text, url, date, enum, ref); always a card, and the kind exists only after your yes |
| `propose_agent`, `claim_agent` | propose a new agent (a name, rights, a platform, why, up to 5 first commitments); always a card, and the agent may get only rights that the proposer holds. You answer that card in the Ken app only (`decide` elsewhere gives `app_only`). After your yes, the agent that proposed it takes the new token once, within 7 days. An agent that you proposed gets its token in the app (Agents, the agent, Make its token) |
| `tell`, `chat_history` | a free-text report, which Ken turns into the right writes; one client's earlier `tell` messages and Ken's replies |
| `clarify` | an agent answers Ken's question about its own write (`questions` in a write's answer): is it the same record, which value is true now. What still needs your yes stays a card; a question it does not answer comes to you after 10 minutes |
| `hydrate` | day zero: build your world in batches you confirm |
| `pending`, `decide` | the open cards, and your answer to one |
| `cards`, `card`, `answer` | the card API: the open and the answered cards; one card, with what its answer changed; an answer that returns the closed card |
| `inbox`, `inbox_chat`, `inbox_apply`, `inbox_close` | what the Dreamer found overnight, and your answer |

`tasks`, `get_context`, `who_is`, `find` and `world` also take `as_of` (a date or a time): the answer
as Ken held it then. Only a token that may decide can use it, and a forgotten record never comes back.

Every write returns the real outcome and the ids of any cards it raised, so an agent has the facts
to tell you correctly what was saved.

A card from an agent's write that asks a question (is "Lucas" the same person as "Lucas Tallyhouse"?
which value is true now?) goes to that agent first: the write's answer has `questions`, and the agent
answers each with `clarify`. You see the card only when the agent cannot answer (`unknown`, or no
answer in 10 minutes), or when it still needs your yes; until then no list shows it and a tap on it does
nothing. An agent's `same` closes the card only when its note is exactly the note Ken holds. A newer card
from the same agent and the same
`source` withdraws the older open card that the judge names as the same commitment or event, so one
session's repeated reports leave one card, not a pile: the old card loses its Yes and No.

A write that holds a secret (an API key, a password, a card number) returns `secret_blocked`, and
Ken keeps nothing and sends nothing to a model.

The note of a person, a project or an asset says what the thing is, why it matters and where to look.
A note that tells how the thing is today (a count, a version, a list of contents, progress, a "not
yet" state) returns `volatile` from `remember` and `hydrate`: Ken keeps nothing and raises no card, and
the text says what to send. Ken does not rewrite the note. The judge makes this check, so with no
model there is none. Other kinds, events and commitments are not checked.

## HTTP

`ken-mcp --http` serves the MCP endpoint at `/mcp`, the web UI, and a few plain routes for a client
with no MCP (a phone Shortcut, a script, an n8n flow). Each takes the same token
(`Authorization: Bearer <token>`):

| Route | What it does | Right |
|---|---|---|
| `POST /` | send text; returns Ken's reply | propose |
| `GET /today` | your open commitments in their deadline lanes | read tasks |
| `GET /pending` | the open cards | read |
| `/turns` | Ask, below | the owner only |

### Sign-in for apps (OAuth 2.1)

`/mcp` answers a call with no token `401` with `WWW-Authenticate: Bearer resource_metadata=...`, so an MCP
app can sign in. Every address starts with `http.url` (default `http://127.0.0.1:<http.port>`):

| Route | What it does |
|---|---|
| `GET /.well-known/oauth-protected-resource/mcp` | who signs apps in for `/mcp` (RFC 9728). With `?agent=<name>`, the resource is `/mcp?agent=<name>` |
| `GET /.well-known/oauth-authorization-server` | the endpoints below (RFC 8414) |
| `POST /register` | an app registers (RFC 7591). Redirects: `http` on this computer (any port), and the callbacks of claude.ai, claude.com and chatgpt.com |
| `GET /authorize` | PKCE (S256); goes to the consent page |
| `GET /connect`, `POST /connect` | the consent page and its answer: the owner only (a loopback browser on the engine's port, or your `http.token`), with a one-time nonce; a form from another site is refused |
| `POST /token` | code or refresh token: an access token (1 h) and a new refresh token (the old one stops working) |
| `POST /revoke` | the app signs out: that grant and its agent token end |

A grant acts as one principal, on `/mcp` only (never on `/tokens`, `/turns` or the consent page). As an agent, it is one more token of that agent (`ken token list` shows it), so its
rights, Pause and `ken token revoke` apply at once. As **You**, it works while `http.token` stays the same. Ken keeps
each token as its sha256 only. An engine with no token signs no app in.

The owner's routes for agents and their tokens (`/tokens`) take the web UI's session only, so no
agent can make tokens. So does `PUT /kinds/<plural>` `{one, description, fields, new?}`, the Ledger's "Add a
kind" and "Edit kind": your own kind, saved at once with no card after the same check as `define_kind`. A bad
one is 400 with the reason, and nothing is saved. With `"new": true`, a kind that exists is 409. A built-in
kind's name is reserved, so it never changes.

## Ask: your chat with Ken

Ask is your own chat with Ken. Ken answers with its own tools, on the `reasoning` model under
`llm:` (to pin a model: `llm.overrides.Ask`). Only your token, or the web UI's login, can use it:
an agent's token gets 403. What Ask writes is yours, as if you typed it (source "Ken chat").

The routes: `POST /turns` `{text, thread?, card_id?}` starts a turn (202). Poll
`GET /turns/<id>` until `status` is no longer `working`; it lists the tools Ken used so far.
`POST /turns/<id>/stop` stops it. `GET /turns?thread=<key>` reads one thread. `POST
/turns/<id>/thumb` `{thumb: "up" | "down"}` grades the answer. A turn about a card
(`card_id`) has the card in its context; you answer the card with its own Yes and No. Ask never
answers a card, forgets or applies a fix by itself: text in your ledger comes from others too.

Each answer is one line of text plus one element: a table, a card, a grouped list, a timeline and
so on. Ken drops each element that the data it read cannot fill. A Decisions client then picks one
of the rest. Turn on TypeSafe's Jev for Ask only (the writes keep their judge under `decisions:`):

```yaml
ask:
  decisions:
    provider: jev
    api_key: "YOUR_TYPESAFE_API_KEY"
```

With no `ask.decisions`, Ask uses `decisions:`, the client that judges the writes.

With no Decisions client, or when it fails or is not sure, the answer is text only. Your thumbs,
with the pick and its confidence, are Jev's eval set.

## Cards in the terminal and a morning push

Your AI app shows each card in the chat. You can also answer from the terminal:

```bash
ken cards              # the open cards
ken decide <id> yes    # or: no
```

`ken push` sends your open cards to any URL that takes a text body, for example an
[ntfy](https://ntfy.sh) topic. Set `push.url` in the config and run `ken push` each morning from
cron or launchd. Nothing waiting means nothing sent. Try it with `ken push --dry-run`.

## Claude Code keeps Ken current

Your Claude Code sessions in one project can report to Ken on their own. Opt in one folder at a time:

```bash
ken hook install ~/code/my-project     # writes the hooks into my-project/.claude/settings.local.json
ken hook uninstall ~/code/my-project   # takes them out of settings.local.json and settings.json
```

The hooks go into `settings.local.json`, not `settings.json`: they hold this machine's paths, and a repo often
commits `settings.json`. Your other settings and hooks stay, also a hook of yours in the same entry.

A session in that folder then sends Ken a short report after 30 minutes with no turn, at least every hour
while it works, and before it compacts. A headless fork of the session writes the report
(`claude -p --resume <id> --fork-session --no-session-persistence`, with no tools and no MCP servers):
your open session gets no extra turn, and the fork leaves no session file. Ken gets only that report, as
`tell` with the source `claude-code:<folder name>`: never the session log, a tool's output or a file. A report
that holds a secret is refused (`secret_blocked`) and nothing is stored. When Ken asks back about the report
(`questions`), a second fork answers them with `clarify`, each with one of the answers the card offers. A sync
that fails (the fork, Ken, or no sign-in) tries again after an hour, at the next turn; the error is in the
session's timer file. Each sync costs one fork of the session (two when Ken asks back), on `hook.model` (default
`sonnet`). The timer of each session and its last report are in `~/.ken/hooks/`, and the log of each sync is
`~/.ken/hooks/hooks.log`.

Where the reports go:

| The runner finds | A sync goes to | The log line ends with |
|---|---|---|
| `ken-tui` next to the `ken` package, or on PATH | `ken-tui call tell` and `ken-tui call clarify`, to the Ken that the terminal app finds: the local engine first (the `http` section of the Ken home's `config.yaml`, which `ken init` writes), else the app's sign-in to `KEN_URL` (default `http://127.0.0.1:8765/mcp`, the Ken Mac through `ken-net connect`), kept in the macOS Keychain | `via ken-tui` |
| no `ken-tui` | the engine on this machine, through the Ken home, as `ken decide` does | `via the local engine` |

With `ken-tui`, a report that holds a secret is refused on this machine, before it is sent. The runner keeps no
token in a file. On a local Ken there is nothing more to set up: `ken init`, then `ken service install` (it keeps
`ken-mcp --http` running), then `ken hook install <folder>`. When `ken-tui` finds no Ken, each sync fails with "No
Ken found: run ken init first". On another machine with nobody signed in, it fails with "Run ken-tui and sign in first"
(`tui/README.md`).

## Settings

Every setting, with a comment for each, is in
[engine/config.example.yaml](../engine/config.example.yaml). Your own config is
`~/.ken/config.yaml`.
