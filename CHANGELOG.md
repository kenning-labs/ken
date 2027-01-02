# Changelog

## 0.2.0 — 2027-01-02

- A card that adds an agent is answered by the owner's own client on the Ken machine: `ken decide`, or a call with
  the owner's token (`http.token`, which the terminal app there uses). Before, only the web UI answered it (the
  `X-Ken-UI` header). An app signed in with OAuth, as You too, still gets `app_only`, and so does any client of an
  engine with no token.
  - The owner makes the token of an agent that the owner proposed with `ken token add <name>`.
- Breaking: the web UI is gone. The terminal app is the owner's app.
  - `ken-mcp --http` serves `/mcp`, Ask (`/turns`, `/threads`) and the OAuth sign-in. `GET /`, `/login`, `/logout`
    and every other path answer 404 (401 with no token). The wheel no longer ships `ken/web/`.
  - The owner's HTTP routes `GET|POST /tokens`, `PATCH|DELETE /tokens/<name>` and `PUT /kinds/<plural>` are gone.
    Use `ken token list|add|revoke`. An agent proposes a kind with `define_kind` (a card).
  - The MCP tool `reads` and the read log are gone. An old database keeps its `read_log` table, and Ken no longer
    writes it.
  - Pause and Resume of an agent were in the web UI only. An agent that was paused stays refused: `ken token revoke
    <name>`, then `ken token add <name> --rights ...` makes it live again.
  - The `ui:` config block (`mcp_url`, `account_url`, `bar_url`) and `KEN_APP_URL` are ignored. The last line of
    `hydrate` is always "Your world is ready. Ask me anything about it."
- Breaking: the parked features are gone.
  - The Dreamer and its Inbox: the MCP tools `inbox`, `inbox_chat`, `inbox_apply` and `inbox_close`, `ken dream`
    and the `dreamer:` config block. The `inbox` right is gone: a stored token that lists it still loads, and
    `ken token add` refuses it. An old database keeps its `dream_items` table; a new one has none.
  - The OpenAI Decisions and TypeSafe Jev judge. The `decisions:` and `ask.decisions` config blocks are ignored: the
    fast-tier model judges each write.
  - Ask's message types (table, card, list, timeline and the rest) and its thumbs. An Ask answer is text, and a
    turn no longer has `type`, `data`, `sources`, `jev` or `thumb`. `POST /turns/<id>/thumb` is gone.
  - `ken eval` and its cases (`engine/evals/`), `ken push` and the `push:` config block, and `DASHBOARD.md`.
  - The plain HTTP routes `POST /`, `GET /today` and `GET /pending`. Use the MCP tools (`tell`, `tasks`,
    `pending`) at `/mcp`.
  - `ken init` no longer adds Ken to Claude Code at user scope, and `--add-to-claude` and `--no-claude` are
    gone. Its last screen prints the per-project command: connect each project folder as its own agent.
  - `ken-net serve` checks the engine's gate with `GET /threads` (before: `GET /today`).
- Ken updates itself to each new release: a `v*` tag whose commit is on `main`, never plain `main`.
  - `ken service install` (and `--connect`) adds a job that runs `ken update` every hour
    (`com.kenninglabs.ken-update`; on Linux `ken-update.timer`), when the git clone is in `~/src/ken` (or
    `KEN_SRC`). `ken service uninstall` removes it, and `ken service status` shows it with the last line of its log.
  - `ken update` fetches the tags. For a newer release it copies `ken.db` to
    `backups/ken-update-<time>-<tag>.db` (the newest 3 stay), checks out the tag, runs `uv tool install`, builds
    `ken-tui` and `ken-net` again when they are installed (each to a temp file, then a move), and runs
    `ken service install` in the mode of this machine. Then it checks for 30 s: `ken --version` is the tag, and
    `ken-mcp --http` answers and the engine runs (on another machine: `ken-net connect` listens).
  - When a step fails, it checks out the commit it had and installs it again. It does not restore the database.
    It writes the release in `~/.ken/update-failed` and does not try it again; the next release goes ahead.
  - `ken update --check` only says what it would do. Each run writes one line to `~/.ken/logs/update.log`.
  - A release must set its version (`engine/pyproject.toml` and `ken/__init__.py`) to its tag: else its check fails.
- On Linux, `ken service install` restarts the jobs (`systemctl --user restart`). Before, `enable --now` left a
  running engine on its old code after a reinstall.

- Ask's connect steps say to run the commands on the computer where the app runs: the address is the same on
  every computer, and a computer that is not the Ken server runs `ken service install --connect` once first.
- Breaking: the leftovers of Ken Cloud and of old databases are gone.
  - A database from an engine older than this one must first start once on the previous release. The one-time
    upgrade steps are gone: the `changes` backfill, the author retag, the unname of old forgets, the blanking of
    old forgets in the bus (`bus_unsaid`), the `scheduled_for` rename, the `raised_by` backfill and the drop of
    the old connector tables.
  - `mcp` is a required dependency. The `[mcp]` extra is gone: install with `uv tool install "<clone>/engine"`.
    Before, `ken service install` added a `ken-mcp --http` job that died at start without the extra.
  - `http.agent_tokens` in config.yaml is gone. Make each agent with `ken token add <name> --rights read,propose`,
    or let it sign in with OAuth. A config token no longer works.
  - The owner's token in the path (`/t/<token>/mcp`) is gone. Send it as `Authorization: Bearer <token>`.
  - `POST /secret-check` is gone (Ken Cloud's chat used it). The secret filter still checks every write.
  - OAuth: an app signs in only from a loopback address (Claude Code, the terminal app). The Claude and ChatGPT
    web callbacks are gone.
  - The MCP server names the GitHub repo as its website, with no icons.
  - `ken init` ends with the per-project OAuth command of the README (`claude mcp add --transport http --scope
    project ken "http://127.0.0.1:8765/mcp?agent=<name>"`).
  - Removed with no change in behaviour: `server.json`, `glama.json`, the MCP Registry workflow, `.dockerignore`,
    `docs/ken-cloud.md`, `docs/install.md` (the README is the install), and the internal `agents/`, `tools/` and
    `capabilities.py` modules (the reconciler is `ken/assistant.py`).
- The terminal app draws the Markdown in Ken's words, so no mark shows raw: `**bold**` is bold, `` `code` `` and
  code blocks are in the accent colour (a code line stays on one row when it fits, else it breaks at a space),
  `#` headings are bold, list items get `•` or their number with a hanging indent, and `[text](url)` shows as
  "text (url)". Of the rest (italics, tables, quotes, rules) only the words stay. This holds for Ask's answers and
  for Ken's other replies in the chat; cards and your own text do not change.
- The terminal app shows a cursor in its text inputs: the chat and the "What came of it?" and "Why?" lines. It is
  the terminal's own cursor, a blinking block in the accent colour (it does not blink when the system asks for
  reduced motion). Before, no cursor showed: OpenTUI swaps the colours of an inverse cell and also sends the inverse
  code, so the terminal swapped them back.
  - The input has a rounded frame in the accent colour, with `›` and the hint inside.
- Ask tells you how to connect an app to Ken: ask "how do I connect codex". Its prompt holds the steps for
  Claude Code, Codex, OpenCode, Grok Build and Cursor, the token way, another machine and cloud apps, with the
  exact commands (for these answers only, it shows commands and addresses). The README table "Connect an agent"
  has the same commands. The terminal app's empty chat suggests the question.
  - Cursor (now the Grok Build desktop app) connects with a token: its OAuth sign-in registers a web callback
    on cursor.com, which Ken refuses.
- `ken service install` keeps `ken-net` running too, so Ken stays on your tailnet with no open terminal.
  - On the Mac that runs Ken: when `ken-net` is on PATH and config.yaml has an `http` section, a third job keeps
    `ken-net serve` running (`com.kenninglabs.ken-net`, `ken-net.service`).
  - On another machine: `ken service install --connect` keeps only `ken-net connect` running. It needs no engine
    and no config.yaml.
  - Install waits up to 15 s and writes the Tailscale login link of `ken-net` (the first time) or its ready line.
    The log is `~/.ken/logs/net.log`. `ken service uninstall` and `ken service status` include the job.
- The terminal app's eye is white with a dark pupil in the dark theme too. Before, its inside was the dark
  background, so the eye looked dark.
- The terminal app chats through Ask on another machine too. Run `ken-net connect` there, then `ken-tui`.
  - The app signs in with OAuth at `http://127.0.0.1:8765/mcp` (the new default of `KEN_URL`). Pick "You" on the
    consent page. Ken Cloud is no longer the default.
  - The engine: a sign-in as You may use Ask (`/turns`, `/threads`). A sign-in as an agent gets 403 there. The other
    owner routes (`/tokens`) still refuse every sign-in.
  - With no config and no sign-in, the app looks for Ken at `KEN_URL`. When nothing answers, it shows how to get
    one: `ken init` on the Mac that runs Ken, `ken-net connect` on another machine.
  - The Keychain item keeps the address of its sign-in. A sign-in for another address (an old Ken Cloud one) does
    not count: the app signs in again.
- The engine copies `ken.db` once a day to `backups/ken-daily-YYYY-MM-DD.db` next to it, and keeps the newest 7.
  The copy sits on the same disk: it guards against a bad write or a bad upgrade, not against a dead disk. To go back
  to one: `ken service uninstall`, copy it over `ken.db` (and delete `ken.db-wal` and `ken.db-shm`), then
  `ken service install`.
- `ken service install` on macOS no longer fails on a reinstall with "Bootstrap failed: 5: Input/output error".
  `launchctl bootout` returns before the old job has exited, so install now tries the bootstrap again for up to
  10 s. Before, one of the two jobs often stayed stopped.
- The terminal app's chat goes through Ask when the app holds the owner's token (the Ken on this machine).
  - Every message goes to Ask (`POST /turns`, then `GET /turns/{id}` about once a second), in one thread, `tui`. The
    old routing (a question to `find`, other text to `tell`) stays for any other token, such as the Ken Cloud
    sign-in. The app asks `GET /threads` once when it connects, to know which one it holds.
  - While Ken works, one dim line shows its step. `esc` stops the turn (`POST /turns/{id}/stop`). After 3 minutes
    the app stops it and says so.
  - The answer shows Ken's words, one dim line for each write, and the rows of a table, a group, a person or an
    entry. Another message type shows its words only.
  - `d` on a card sends its `card_id`. `d` on a commitment sends its title and id with your words. A card that a turn
    raised asks y or n in the chat.
  - When Ken refuses a message, the chat shows why, and the text stays in the input.
- The chat's line breaks: a text with line breaks wraps line by line, a blank line is one empty row, and a list line
  keeps its indent. No row holds a line break now. Before, a line break in a row started a new line at column 0 and
  covered the row below it.
- Sign in to the local Ken from an MCP app, as one agent. `ken-mcp --http` is now an OAuth 2.1 server for its own
  `/mcp`: `claude mcp add --transport http --scope project ken "http://127.0.0.1:8765/mcp?agent=<name>"`, then
  `/mcp` and Authenticate. The consent page picks who the app acts as: a new agent (the default, named by
  `?agent=` or the app's name, with Read and propose, Propose only or Read only), an agent you have, or You (last).
  The app's token acts as that agent: its writes are its cards, and its Pause and `ken token revoke` end the
  sign-in. `http.token` and the tokens of `ken token add` work as before.
  - New setting `http.url`: the engine's own address, the issuer of every OAuth address. Default
    `http://127.0.0.1:<http.port>`.
  - The page answers only the owner: a browser on this computer at a loopback host with the engine's port, or a
    call with `http.token`. Its form refuses another site and needs a one-time nonce.
  - Redirects: loopback `http` on any port, and the callback paths of claude.ai, claude.com and chatgpt.com.
  - New tables `oauth_clients` and `oauth_tokens` in `ken.db` (tokens as sha256 only). An engine with no token
    signs no app in.
- The terminal app's console is quieter.
  - A card is one row: the question on the left, and who asks and when, in dim, on the right. The agent and the
    tag show only in the details.
  - Lately shows only what your agents and Ken wrote today with no card (a change with no `card_id`), at most 2
    rows, under the head "Lately  written with no card". A card adds no Lately row. With none, Lately is hidden.
  - A commitment row has a shorter time column: `16:00`, `due` or `! 3d late` (in red) in Today, and `Sat 2 11:00`
    or `due Mon 4` in the next 7 days. A bar in the agent's colour marks a commitment that an agent owns
    (`owner_type`). A person as the owner shows only in the details.
  - One footer line: the keys of the selected row, then `tab chat` and `? keys` in dim. The details have no keys of
    their own. While a done or drop line is open, the footer shows only its own keys.
  - Each agent keeps one of the five colours. The first time the app sees an agent, it takes the next colour in
    order and keeps it in `tui.json` in the Ken home. You stay in ink, and Ken in the accent colour.
  - The accent marks only Ken and the selection: a Proposed value is bold, a done `✓` is dim, and a new row only
    glows. New colours: the glow on dark, and the dim text and the agents' colours on a light terminal (4.5:1 or
    more).

- The terminal app: the details of the selected row are always in one place, and you can close a commitment.
  - Wide (88 columns or more), the details are the right column, from the top. Narrow, they are a block at the
    bottom, above the keys. Only the content follows the cursor. The keys for that row end the details. `enter`
    no longer opens or hides them, and the footer shows only `tab`, `j k`, `?` and `q`.
  - `x` marks a commitment done at once when nothing can change. When another person or an agent owns it, an agent
    added it, or it has a deadline, one line asks "What came of it?" and says why (`enter` skips). The note goes
    to Ken as `tell` with the commitment's `task_id`, after `complete_task`. When Ken adds a commitment from the
    note, the message line names it.
  - `⌫` (Backspace or Delete) drops a commitment. One line asks "Why?", and `discard_task` keeps the reason.
  - `d` on a commitment opens the chat with the commitment in a box. Your words go to `tell` with its `task_id`.
  - A done or a drop waits 5 seconds, as an answer does: `z` takes it back. When a new read shows that the
    commitment of an open line was closed elsewhere, the line goes, and nothing is sent.
  - Lately also shows what Ken itself changed.

- Local Ken is the default setup: the engine, `ken-mcp --http` and the terminal app run on your own machine, with
  no sign-in. The README and `docs/install.md` now show only this install (uv or pipx with the `[mcp]` extra,
  `ken init`, `ken service install`, then `ken`). `docs/ken-cloud.md` stays.
  - `ken-tui` and `ken-tui call` (what the Claude Code hooks run) find Ken in this order: `KEN_URL` or `KEN_TOKEN`
    in the environment; the local engine of the Ken home (`KEN_HOME`, else `~/.ken`: `http.host`, `http.port` and
    `http.token` in `config.yaml`; a host of `*` or `0.0.0.0` means `127.0.0.1`); the Ken Cloud sign-in in the
    Keychain. With none, the app shows how to set Ken up (`ken init`) and does not open the browser, and
    `ken-tui call` writes "No Ken found: run ken init first" and exits 1. To sign in to Ken Cloud the first time,
    start the app with `KEN_URL=https://api.kenninglabs.com/mcp`.
  - `ken service install` also keeps `ken-mcp --http` running when `config.yaml` has an `http` section: a second
    launchd job (`com.kenninglabs.ken-mcp`, log `logs/mcp.log`) or systemd unit (`ken-mcp.service`). It refuses
    while a `ken-mcp --http` that you started by hand holds the port. `ken service uninstall` removes both jobs.
  - `ken init` writes an `http` section into a new `config.yaml`: `127.0.0.1:8765` with a new random owner token,
    which it never prints. A config with no `http` section gets it added at the end; the rest of the file stays.
    So the web UI now asks once for `http.token`.
- `ken-net` (`net/`, Go): it puts the engine on your Mac on your own tailnet, the way the Rex server does. It
  embeds Tailscale, so the Mac needs no Tailscale app, and each machine logs in one time.
  - `ken-net serve`: the node `ken` answers `https://ken.<tailnet>.ts.net/mcp` and sends each call to the engine.
    It lets a call go on only from a device of the node's owner (Tailscale `WhoIs`) or a login in `--allow`. It
    adds no token: each call keeps its own `Authorization` header, so each app signs in as one agent. Only the
    owner's devices reach the consent page (`/connect`), and there `ken-net serve` adds the owner's `http.token`.
    A login in `--allow` reaches only `/mcp`. It does not start without `http.token`, or when the engine answers
    a call with no token.
  - `ken-net connect`: on another machine, `http://127.0.0.1:8765/mcp` goes to `ken-net serve`. An app (or
    `ken-tui`) signs in there: the browser opens the consent page one time. Pick You for your own `ken-tui`, or
    an agent for another app.
  - `ken-net status`: the node, its tailnet address and its login. See `net/README.md`.
- The engine refuses a request whose path has a control character (`400`), before any route. Before, the router
  read `/connect%0A` as `/connect`.
- The Claude Code hooks send their reports to Ken Cloud. When the runner finds `ken-tui` (next to the `ken` package,
  or on PATH), each sync runs `ken-tui call tell` and `ken-tui call clarify` with the app's Ken Cloud sign-in. With
  no `ken-tui`, a sync goes to the engine on this machine, as before. Each line of `hooks.log` says which way the
  sync went (`via ken-tui` or `via the local engine`), and the waiter now writes a line for each sync, not only for
  a failed one. With `ken-tui`, a report that holds a secret is refused before it leaves this machine.
  - `ken-tui call <tool> '<json args>'`: one MCP call with the stored sign-in (or `KEN_URL` + `KEN_TOKEN`), and the
    JSON result on stdout. It never signs in and never prints a token. When nobody signed in, it writes "Run
    ken-tui and sign in first" and exits 1.
  - Two processes can refresh the Ken Cloud sign-in at the same time: the open app and a hook's `ken-tui call`.
    Now one refresh runs at a time, under a lock in the Ken home. Before a refresh, the process reads the Keychain
    item again and uses newer tokens that another process stored. A refresh that fails no longer deletes the stored
    sign-in.
- The terminal app: `tui/`, one binary (`ken-tui`, Bun and OpenTUI). It shows the console (the cards that wait for
  you, today, the next 7 days, and the last 3 things your agents did) and a chat with Ken. Press `y` or `n` to answer
  a card, `x` to mark a commitment done, and `z` in the next 5 seconds to undo it. The app sends each answer 5
  seconds after the key; on quit it sends what still waits. It reads and writes Ken Cloud over MCP only. The first
  run signs in with OAuth in the browser (PKCE, a loopback redirect), and the tokens go in the macOS Keychain
  (item `ken-tui`). `KEN_URL` and `KEN_TOKEN` point it at another engine with a plain token. A question in the chat
  is answered from `find` and `who_is`, with no model; other text goes to `tell`. See `tui/README.md`.
  - A bare `ken` in a terminal now opens the app when `ken-tui` is next to the package or on PATH. With no terminal
    (a script, a service, a pipe), or with no app, a bare `ken` runs the engine as before. The hints that said "run
    `ken`" to start the engine now say `ken run`.
- Claude Code keeps Ken current: `ken hook install <project folder>`.
  - It writes a Stop and a PreCompact hook into that folder's `.claude/settings.local.json`, not into
    `settings.json`: the hooks hold this machine's paths, and a repo often commits `settings.json`. It changes no
    other setting or hook (also not a hook of yours in the same entry), and it writes the file whole or not at all.
    It refuses no folder, a missing folder, the home folder (its settings are global) and a settings file that is
    not valid JSON or not in the shape Claude Code reads. `ken hook uninstall <folder>` takes the hooks out of
    `settings.local.json` and `settings.json`.
  - A session in that folder sends Ken a short report after 30 minutes with no turn, at least every hour while it
    works, and before it compacts. The Stop hook only moves the session's timer; one waiter per session does the
    rest and stops after an idle sync.
  - A headless fork of the session writes the report: `claude -p --resume <id> --fork-session
    --no-session-persistence`, with no tools and no MCP servers, on `hook.model` (default `sonnet`). Your open
    session gets no turn, and the fork leaves no session file. The fork's own hooks do nothing (`KEN_SYNC=1`).
  - Ken gets only the report, as `tell` with the source `claude-code:<folder name>`: never the session log, a
    tool's output or a file. A report that holds a secret is refused (`secret_blocked`), and nothing is stored.
    When the answer has `questions`, a second fork answers them with `clarify`; an answer that the card does not
    offer is dropped. A fork that finds nothing new sends nothing.
  - A sync that fails (the fork, a timeout, the engine) does not try again for an hour, and the error stays in
    the session's timer file. When only the answers to Ken's questions fail, the report is not sent again, and
    you get the cards.
  - The runner reaches the engine on this machine through the Ken home, as `ken decide` does, and keeps no token
    in a file. The timers and the last report of each session are in `~/.ken/hooks/`; `hooks.log` has one line per
    sync (the outcome and the card count, never the report).

- Fewer cards from an agent's reports: one card per thing from one source, and the agent answers Ken's
  questions before you see them.
  - A newer card from the same agent and the same `source` withdraws the older open card that it repeats.
    For a commitment or an event, the judge names the older card (one judge call, only when that source has an
    open card of that type). A card on the same record was replaced before too; now each withdrawn card has an
    audit row `card_withdrawn` that names the new card and why. A tap on a withdrawn card does nothing, and its
    outbox entry gets a new version with no Yes or No (`withdrawn`, `replaced_by`).
  - Ask-back: a card that asks a question (is "Lucas" the same person as "Lucas Tallyhouse"? which value is true
    now?) from an agent's write goes to that agent first. The write's answer has `questions`: the card id, the
    question and the answers it takes. The new MCP tool `clarify(card_id, answer)` answers one. `unknown` shows
    the card to you now. `same` closes it only when the note is exactly the note the record holds; `old`
    withdraws the agent's own card. Any other answer shows you the card with what the agent said, or a plain
    "Save" card in its place (`different`).
  - While the agent can answer, the card is not in the outbox, not in your lists and not in the write's `cards`,
    and a tap on it does nothing. A card that would replace one you already see is not held: it takes that
    card's place at once. You see it 10 minutes after the write (`gate.ASK_BACK_MS`) when the agent does
    not answer, or at once when you apply an Inbox fix on its record. Your own words (the web UI, Ask, a token
    with `provenance: "user"`) ask you at once, as before.
  - Database: a new column `pending.held_until`, added at the start.

- New agents from a card: an agent proposes a new agent, you answer one card, and the agent that proposed it
  gets the new token one time. You fill in no form. Ken runs no agent: an agent is a caller with its own
  rights and token, as Plug in makes one.
  - `propose_agent(name, rights, why, platform, commitments)`: always a card, and no trust setting applies
    it. Each right must be one that the proposer holds (`decide`, `inbox` and `as-owner` only when it holds
    them as they are). A wider ask is refused at once, with the rights it lacks, and no card is made. Ken
    also refuses a name that is live or that has an open card, a paused or revoked proposer, and a 4th open
    agent card from one caller.
  - The card: "Add the agent <name>?", with the platform, the rights in the words of the Agents page, why,
    the first commitments (up to 5) and who proposed it. Yes or No only: an edit is ignored.
  - You answer this card in the Ken app only. `decide` from any other client (an MCP client, an OAuth app,
    stdio, `ken decide`, the Ask loop) gets `app_only`, and the card stays open. An OAuth app acts as you, so
    it cannot approve the agent that it proposed and then take its token.
  - On Yes: Ken makes the agent with its rights and platform and no token, and adds its first commitments
    (owner `principal:<name>`, your instruction through the card). The agent records who proposed it and the
    card. A name that went live while the card waited fails the yes, and nothing is made.
  - `claim_agent(card_id)`: the one handover of the token. Only the proposer can call it, only after the
    yes, only one time, and only within 7 days. Ken mints the token at that time and keeps only its sha256.
    The claim and the token are one transaction: a failure leaves the claim open. The token is in that
    answer only, never in an event, a change, a card or a read. A lost token: Replace the token on the
    agent's page.
  - An agent that you proposed yourself (from any of your own clients, an OAuth app too) is never claimed
    over MCP: all your clients are the one principal `owner`. Make its token in the app: Agents, the
    agent, Make its token (shown once).
  - Agents: the page of such an agent says "Proposed by <name> · approved <date>". The server's
    instructions tell an agent the flow in one sentence.
  - Database: three new columns on `principals` (`proposed_by`, `card`, `claimed_at`), added at the start.

- Commitments for agents: you give an agent a commitment in the web UI, the agent pulls its own, and its
  reports show where you gave it.
  - `tasks(mine=true)`: only the caller's own commitments, by the principal of its token (`principal:<id>`;
    the owner's token: your own). It wins over `owner`, so an agent cannot read another agent's queue through
    it. The server's instructions tell an agent that you give commitments to: call `tasks(mine=true)` at the
    start of each run, work them, and report each with `tell(text, source, task_id)`. Ken runs no agent and
    has no scheduler: the agent calls.
  - Each row of `tasks` has `last_report` ({what, when} of the newest report on it, or null), from one read
    for all rows. A caller that cannot read events gets null.
  - Agents: an agent's page has Commitments (its open ones, each with its deadline and its last report, or
    "No report yet") and a form "Give <name> a commitment" (text, an optional deadline). It sends `add_task`
    with `owner: "principal:<name>"`, as your own write. The list shows how many open commitments each agent
    has.
  - Home (Due this week) and the Ledger board: the owner's name on a commitment's row opens "Assign to…": you
    or a live agent. A pick sends `assign_task` as your own write; the row shows the new owner at once.

- Install, for an agent (a test on a clean Ubuntu 24.04, 2026-12-11): the README prompt says that a web UI
  built after the install needs the install again (the wheel copies `ken/web`), that a new MCP server loads
  only in a new session (the agent calls `tasks` when it can, else it tells you to restart it), and that
  `ken-mcp --http` runs only while its terminal stays open. AGENTS.md points an agent asked to install Ken
  to that prompt. `mcp` is pinned below 3.
- Durable text: a record says what a thing is, why it matters and where to look. It does not tell how the
  thing is today. A fact that a reader can look up at the link stays out of Ken.
  - The check: a typed write of a person, a project or an asset (`remember`, and each such item of a
    `hydrate` batch; from an agent, and from Ask) goes to the judge with one more question: does this text stay true for months, with no
    count, version, list of contents, progress or "not yet" state? On a clear no, the write answers the new
    outcome `volatile`. Nothing is saved and no card is raised. The text tells the agent what to do: "not
    saved: this note tells how the thing is today (a count, a version, a list of contents or a state). Send it
    again with only what stays true: what the thing is, why it matters, where to look. Or send the facts with
    tell() and Ken writes the record." Ken does not rewrite the note. An audit row (`volatile`) keeps the
    judge's answer, never the note.
  - Not checked: preferences, facts, decisions, records of a defined kind, events, commitments, forgets, what
    Ken writes from a `tell`, the Dreamer's chat, and your own tap on an Inbox fix. `provenance: "user"` does
    not skip the check: a typed note is the agent's wording.
  - A quality check, not a safety check. With no model, over `llm.daily_cap`, or when the judge gives no
    answer, the write goes on as before. A write of another kind gets no new model call and no new question.
    A person, a project or an asset in a `hydrate` batch for an empty kind now costs one judge call each
    (that batch had no judge before).
  - The words: the MCP server's instructions, the descriptions of `remember` and `hydrate`, the plan that
    `hydrate()` returns (it asked for "where it stands" before) and the prompt of the reader of `tell` reports
    hold the rule.
  - `ken eval durable` runs the real judge on the 25 notes in `engine/evals/durable.jsonl`: it must keep the
    13 durable ones and refuse the 12 volatile ones. It prints each answer, counts the two kinds of error
    apart, and shows the gap that the threshold must sit in. The threshold is `DURABLE_MIN` in
    `consent/judge.py` (0.3: the judge must give the text less than a 30% chance to stay true).
  - An agent that reads outcomes: `volatile` is new, and it means "not saved", as `secret_blocked` does.
- The author tag of Ken's own writes is now `ken`: the reader of `tell` reports (the reconciler), a typed write,
  the gate's own cards and the maintainer. A client that reads the tag must change.
  - `raised_by` of a card (`pending`, `cards`, `card`, `answer`) says `ken` for a card that Ken itself proposed.
    A record's save note (`detail` in the `history` of `who_is`) says "proposed by ken", a line of `ken activity`
    says "by ken: added", and `ken eval` has the row `ken`.
  - A database is migrated at its first open, one time (kv `author_retagged`): `pending.author`, the `via` of an
    act card's `pending.meta`, `outbox.author`, `audit.reason` (the tag at its fixed place in a line, and `author`
    in a `card_outcome` row), `changes.note`, the notes in the old `structured.changelog`, and what the agents
    inside the engine left before they went (`audit.ref` of their error rows, two `stats` rows). It changes only
    the tag, only where the engine wrote it: never the text of a record, a card, a message or an Ask turn. An Ask
    turn keeps what it showed. Stop the old engine before the new one opens the database: a card that the old
    engine raises after the migration keeps the old tag.
  - The web UI reads the tag as it is in the data and shows it as "Ken" in a record's history.

- Agents: you can use a revoked name again, and a lost token has a fix.
  - Plug in accepts the name of a revoked agent. The agent is live again, with the rights and the platform you
    pick, one new token and a new "Plugged in" date. Its old tokens stay revoked. `ken token add NAME --rights ...`
    does the same. Before, Ken refused a revoked name for ever: `POST /tokens` with `"new": true` answered 409,
    and `ken token add` said "choose another name". A live name is still refused (409). The `token_added` audit
    row of a name that was revoked has `"revived": true`.
  - An agent's page has "Replace the token". After you confirm, Ken makes one new token with the same rights,
    stops the other tokens of that agent, and shows the new token one time with the setup for its platform. The
    agent keeps its name, its rights and its history.

- Plug in and an agent's page: you decide the rights of a bot that reads the web (Grok). Every preset and every
  switch works for it, as for any platform. Grok still starts Write-only, the safe choice. While a Grok agent
  has a read right, one line under its rights says the risk: a post on the web can tell it to copy what it
  reads in Ken. Nothing blocks. The engine did not block it before either.
  - Plug in has two Grok platforms: Grok Bot (the Grok app: a remote MCP server in the bot's connector
    settings) and Grok Build (the `grok` CLI: `grok mcp add --transport http ken <url> --header ...`). An agent
    plugged in as "Grok" before shows as before.
  - A Plug in hint in red (this warning, a bad name, a refused token) now shows red: a step's grey text
    style hid the red before.

- A card about a kind, or about a record of a defined kind, says it in words, not as the JSON Ken stores.
  - The card API (`pending`, `cards`, `card`, `answer`; also `ken cards` and the digest): `question`,
    `current` and `existing` read 'Kind "x_post" (X posts): A post published on X. Fields: url (url,
    required); idea (ref to ideas); ...' or 'title: Agents forget; status: new' (the kind's field order, a ref
    by its record's name). The new key `json` = `{proposed, current}` keeps the JSON as stored, parsed: an
    edit still takes JSON. Storage does not change, and a card about a built-in kind is as before.
  - Home and Ask: Now and Proposed show a kind's description and its fields (type, required, enum values,
    what a ref points to), and a record's fields as label and value, as its Ledger page shows them.

- Add a kind: you define and change record kinds yourself, in the Ledger. "Add a kind" (with a plus, at the end
  of the kind switcher; on a phone, the last choice of its select) opens a form in the peek: the name, the
  plural (filled from the name), one sentence on what it is, and a row per field (name, type, required; the
  values of an enum, comma-separated; the kind a ref points to). Save goes to the new kind. A defined kind's
  page has "Edit kind": the same form, filled in; its name and plural stay. A built-in kind has no form.
  - `PUT /kinds/<plural>` `{one, description, fields, new?}`, an owner-only route (as `/tokens`): your own
    kind, saved at once with no card, as your other own edits (Mark done, Change deadline). It runs the same
    check as `define_kind` (reserved names, types, enum values, ref targets) and answers 400 with the reason
    on a bad one, and nothing is saved. With `"new": true`, a kind that exists is 409, never changed. Agent
    and reader tokens get 403.
  - An agent's `define_kind` is as before: always a card.

- Ask: three fixes to card threads and threads.
  - A card thread pins one line: the card's question and its answers (or what you said). A tap on the
    question opens the whole card (what each answer does, Now and Proposed, who asked, the evidence) over the
    thread, so nothing moves; a second tap closes it. Before, the whole card was pinned and covered half the
    screen. On a phone the line no longer opens the peek.
  - A closed card's thread is read-only. The engine answers 409 to a new turn in the thread of a card that
    is answered or replaced, also when the thread already has turns (before, it let the thread go on). A
    closed card with no thread is still 404. The page shows the old turns and, in place of the box, "This
    card is closed. The chat is read-only."
  - `GET /threads` (owner only, as `/turns`): the newest 30 threads, newest first, each with its key, a title
    (its first question, cut to 80 characters), the time of its last turn, and for a card thread its card id
    and whether the card is open. From `chat_turns`, no new table. "Chats" by the Ask title opens the list:
    the main chat first, then the newest; a closed card's thread is muted.
- Kinds that agents define. The new MCP tool `define_kind` proposes a record kind: a noun, a plural (its
  namespace), a description and up to 20 typed fields (`text`, `url`, `date`, `enum` with its values, `ref` to
  a record of a kind). It is always a card, also from the owner's token. Only a yes makes the kind, as the
  record `kinds.<plural>`. The same name again is an "Update kind" card. `forget` refuses a kind.
  - `remember(kind, name, fields)` writes a record of a defined kind: the fields that change, `null` clears
    one. The record keeps its fields as JSON in `content`, so history, search, `as_of` and forget work as for
    any record.
  - The gate checks each write against the definition: an unknown field, a wrong type, a bad url, date or
    enum value, a missing required field, a ref to a record that does not exist. A bad write is `invalid`, with
    the reason, and no card. No judge runs on these writes, because the key is exact. An agent's write is a
    card, as for any kind. A value the record already holds stays as it is, so a ref to a record forgotten
    since never blocks a later write.
  - Your yes checks the card again, against the ledger as it is then (another kind took the name, the record of
    a ref was forgotten): a card that no longer holds fails, and nothing is saved. A bad edit keeps the card open.
  - A write-only token now gets the reason of an `invalid` typed write. The reason names fields and types
    only; a bad ref names only the field. For a token without plain `read`, Ken does not look up a ref (so the
    answer never tells whether a record exists), and an unknown kind lists only the built-in kinds. Your yes
    checks the ref.
  - Rights: plain `read` and `propose` cover the defined kinds. A token with rights for some kinds
    (`read:people`) never sees or writes them. `define_kind` needs plain `propose`.
  - Reads: `who_is` (also with `kind="idea"`), `find` and `get_context` give a record's `fields`. `world` has
    `kinds`: each defined kind, its fields and its newest 50 records, each text cut like a note (`counts` has
    them all).
  - Web UI: the Ledger shows each defined kind in its switcher, as a table with a column for each field, and
    an entry page with the fields. A ref links to its record.

- Forget: the forgotten words now also leave the raw text that Ken keeps of each write and each chat. Before,
  a forget took them out of the search index only (#75): they stayed in `inbox.text`, `outbox.body` and the
  Ask turns. The text becomes `[forgotten]`; every row stays, with its ids and times.
  - Inbox: the writes in the evidence of the record's change rows (the ones that made, changed or forgot it),
    the typed writes whose arguments hold a ref to it by kind and name (also a write that a card said No to, a
    hydrate item, a link), a `tell` message that says its whole name, and the answers to its cards.
  - Outbox: the replies to those writes, and the record's cards (the ones its changes went through, the ones
    on its key: save, update, forget, links, and the ones those writes raised). A blanked body keeps only its
    ids and outcome.
  - Ask: a turn whose data or sources hold a ref to the record (by kind and key: a person called Atlas is not
    the project atlas), or whose question or answer says its whole name, is blanked: question and answer
    `[forgotten]`, no steps, data or sources. A bare name counts only when it is the whole name, 3 letters or
    more and not a common word. A name in any script counts (the old filter missed a Cyrillic name). For a
    person, a turn that says only a part of the name ("Ruth") leaves the search index, as before, but keeps
    its text. Before, a turn whose sources listed the record only lost that source.
  - A write sent before the forget ran before it (the engine runs the inbox in order), so it is blanked, also
    in the same batch. A write sent after the forget keeps its text and runs as sent.
  - After a forget, Ken checkpoints the WAL. It tries a few times while a reader holds an older snapshot, then
    logs an error; the words wait in `-wal` until the next forget's checkpoint.
  - Limits: a row that tells the record's details without its name, and is not linked to it, stays (as in
    the index). A hydrate or a `tell` that also held other records loses their raw text too; those records
    stay. A name as a bare string in another record's arguments (an owner, an assignee) stays. The record's
    key stays in `changes` and `audit` (who, when and what, as in #66), and commitments keep their text and
    the owner name a forget gives them. An open card about the record keeps its proposal until it is
    answered. The Dreamer's Inbox items and `read_log` keep their text.
  - The forgets from before this version get it once at the first start (kv `bus_unsaid`, then a WAL
    checkpoint): by the record's key and title only, up to each record's last forget. Their subject and
    evidence are gone, so a turn or a `tell` that said only the subject stays.
- A daily cap on model calls: `llm.daily_cap`, default 1000 a local day, 0 = no cap. A runaway guard for a
  shared API key (Ken Cloud's free trials).
  - Every model call counts once: a completion (a tool loop is one call), and each OpenAI Decisions or Jev
    call. The count is in memory, per process: a restart starts it again.
  - Over the cap, Ken works as with no model until midnight. A write goes through the gate with no judge
    (as with no model). A `tell` report answers `no_model` and says that today's limit is reached. Ask answers
    503: "Today's model limit is reached". The Dreamer skips the night (a `dream_error` audit row) and its
    Inbox says so. Nothing crashes, and no write is lost.
  - The call that reaches the cap logs one warning.
- Web UI on a host: a line on top. The new config key `ui.bar_url` (Ken Cloud's gateway sets it) reaches the
  page as a `<meta>` tag, like `ui.mcp_url`. The UI GETs it once on load, with the session cookie and
  `X-Ken-UI: 1`. When the answer has `text`, the main area shows one quiet line on top: the text, then a link
  (`link`, `url`). Ken Cloud uses it for the days left in the free trial. The line has a fixed slot from the
  first draw, so the page does not move when it arrives. With no `ui.bar_url` (self-hosted), nothing changes
  and the UI makes no request.
- Web UI: Next steps, a carousel over the page on the first open in a browser. 720 px wide, with one fixed
  size on every slide (a phone: full width, the pictures stacked, and a long prompt scrolls inside its box).
  - Slide 1 gives a prompt to paste into an agent, with three steps on top: Copy (the only action in the
    carousel, "Copy prompt", then "Copied"), paste as the first message (the apps as faces with names), sign
    in when it asks. The prompt shows its sentences as text and its per-app lines as code; when it is taller
    than its box, a footer says "Scrolls · N lines". The agent connects itself, reads the ledger with `world`,
    and calls `hydrate` when the ledger is empty.
  - On a host (`ui.mcp_url`, Ken Cloud) the prompt gives the OAuth address and the commands for Claude Code,
    Codex and Cursor, and asks a chat app (Claude, ChatGPT) to tell the person how to add a custom connector.
    Self-hosted, it connects one more agent to this engine's `/mcp`. The token comes from the environment
    variable `KEN_TOKEN` (made in Agents, "Plug in an agent"): the prompt tells the agent never to ask for the
    token in the chat and never to print it.
  - Slides 2 to 4 only tell what happens next, each with a small picture of the faces: the agent reads the
    mail, chats and docs it can reach and proposes people and projects (`hydrate`), which arrive in the empty
    ledger as one card that waits for you, then land; you say yes to a card and the ledger changes; three
    things for the first day around Ken. Ken's own face receives; the agents' faces change their look (they
    read, they smile when a yes lands). The motion is CSS only, runs only on the slide that shows, plays two
    times, then rests on its last frame. With reduced motion, the last frame shows, still.
  - Next, Back, dots, arrow keys, Skip, Esc and a click outside; focus goes to the overlay (also when the
    slide that held the focus hides). It shows only to a new person: a browser with a last visit
    (`ken-last-visit`) skips it. It never comes back on its own: "seen" is kept in this browser (localStorage
    `ken-next-steps`). "Next steps" in the account menu opens it again.
- Search: `find` reads a full-text index (SQLite FTS5) over commitments, events, records and Ask turns.
  - A word finds its other forms ("budgets" finds "budget", "studies" finds "study") and the words it starts
    ("kitch" finds "kitchen"). It finds whole words and word starts only, not text inside a word: "book" no
    longer finds "notebook". The exact phrase ranks first. The answer has the same shape, and each caller sees
    the same kinds as before.
  - A request from the owner (their token, the web UI, Ask, stdio) is ranked by bm25: a rare word counts more
    than a common one. Any other caller gets the newest hits, ranked by how many of the words each holds, as
    before: bm25 counts every row of the index, also the rows that caller may not see.
  - The query is plain words. Ken quotes each word, so FTS5 syntax in it (OR, NEAR, -, *, a column name) does
    nothing.
  - A request from the owner also gets `asked`: up to 10 earlier Ask turns that match (question, answer cut at
    400 characters, when). Ask uses it to recall earlier chats. An agent token never gets it, and Ken's own
    callers never get it either (the Dreamer, whose model can be another provider's). With `as_of`, `asked`
    lists only the turns up to then.
  - Triggers keep the index in step with every write, so no write path can skip it. A forget removes the
    record's words from the index (FTS5 secure-delete). Every connection now sets `PRAGMA secure_delete`, so
    the bytes of a removed row are zeroed in the file. After a forget, Ken checkpoints the WAL, so its words do
    not stay in `-wal`.
  - A forget also takes out of the index, for good, each Ask turn whose data showed the record. For a person
    or a project, it also takes out each turn whose question or answer says its name or its subject (any case
    or accent), and for a person each part of the name of 3 letters or more ("Ruth"). For any other kind (a
    preference, a fact), only the turns whose data showed it. A turn that tells the record's details without
    its name stays searchable. Every turn keeps its stored question and answer: a later change clears chat
    text, together with the text that the inbox keeps.
  - Restart every engine process right after the upgrade. The first start fills the index once from the rows
    you have, in one transaction (kv `search_filled`). A start that stops before the end leaves nothing, and the
    next start fills it again. On a test database with 100,000 commitments and 30,000 records, the fill took
    0.4 s and the file grew from 23 MB to 39 MB.
  - It needs SQLite 3.42 or newer with FTS5 (the Ken Cloud engine image has 3.46.1). Without it, Ken logs one
    error at start, removes the triggers and the index, and uses the old word match. Ask does not search
    earlier chats then. A later start with FTS5 fills the index again.
  - `find` is faster: on that test database, 1 to 44 ms a query instead of 0.6 to 1.5 s.
- Card API (Phase 2, step 3): three new MCP tools, for the web UI, agents and the Paperclip panel.
  `pending` and `decide` stay as they are.
  - `cards(status, since, until, before)`: the open cards (as `pending`), the cards answered between `since`
    and `until` (default: the last 30 days up to now), newest first, or all. Each card has `status`:
    open | answered. `next`: older answers were cut; ask again with `before=next`. It names the last
    answer listed (its time and row), so a page always moves on.
  - `card(card_id)`: one card. An answered card has its `answer`, `when`, `title`, `evidence` and
    `changes`: what the answer changed in the ledger, as `changes()` lists it (the first 50; `more`
    when cut). An id that is not a card's id is an error. `raised_by` (the author) and `who` (the
    principal) mean the same on an open and an answered card. An answered card keeps no question: a
    forget must be able to take a record's words away.
  - `answer(card_id, approved, edited)`: `decide`, then `card`: the card as it stands, only when the
    caller may read it. A restaled answer has no `card`: its fresh card's id is in `cards`.
  - Rights: `cards` and `card` need `read:any`, `answer` needs `decide`. An agent token sees only the
    cards its own writes raised. Each caller sees only the cards about the kinds it may read.
  - Each `card_outcome` row now keeps the card's title.
- Home: when Needs you and Due sit side by side (1100 px and wider), their cards' top edges now align.
  The Needs you heading has its own row over the left column; Due starts on the next row.
- Fix: forgetting a person no longer makes the owner of their commitments "you". The commitments keep the
  person's name: the record's subject, else its title (`ruth lin`). A saved record's subject is often
  "you" (the gate's word for a record about the user), and the forget wrote that word as the owner. Ken
  does not repair commitments that a forget already gave the owner "you"; the PR lists how to find them.
- Ledger board: a closed commitment is never overdue. A commitment done in the last 7 days sits in the
  lane of the day it closed (Today or This week), drawn as done. Each lane counts its open commitments only.
  A lane shows 8 cards, open ones first, then a "Show N more" button that opens the rest in place.
- Web UI: empty states with Ken's character (a calm face) and next steps from your own ledger, with no
  model call. An empty Ask shows Ken, the box and up to 4 questions in the middle of the page (what is
  overdue, the busiest person and project, what changed today; plain questions on an empty ledger); a
  click sends one. Home's all clear in Needs you shows Ken, one line, and 2 or 3 steps: questions that
  open Ask with the question in the box, and Plug in an agent while fewer than 2 agents have a live
  token. What you answered on the visit moves to the "You answered" peek under the card.
- Ledger: `as_of` reads and valid time (Phase 2, step 2). `tasks`, `get_context`, `who_is`, `find` and
  `world` take an optional `as_of` (a local ISO date or datetime; a date alone is its whole local day):
  the answer as the ledger stood then, from the `changes` table, with times relative to then. A forgotten
  record never comes back. Only a token that may decide can use `as_of`; any other caller gets
  `forbidden`. The cards in the answer are the ones open now.
  - Each change row has `valid_from`: when the change became true. A write with `at` gives that time,
    an event its own time (never later than now), else the commit time. Rows from before have none and
    read as their commit time.
  - A forget now also removes the forgotten record's key from every commitment row in `changes`: the
    row holds what the forget left there (no project; as owner, the name as given that the forget
    wrote, else none). The first start does this once for the earlier forgets.
  - A dated write sets the commitment's `changed_at` and `completed_at`, or the record's `updated_at`, in
    its own transaction (`db.at`). `store.stamp_task` and `store.stamp_structured` are gone.
- Ledger history: a new `changes` table (Phase 2, step 1). Each committed write to commitments,
  events, records, links and dependencies appends one row in the same transaction: the record, the
  fields that changed (`{field: [was, now]}`), who, the card, the write's provenance and evidence,
  and a note. The current state is the projection of the table. On the first start after the
  upgrade, Ken fills it once from the old logs (each record's changelog, the audit trail, the links
  as they are now). Who is unknown where Ken did not keep it, for example the links. Restart every
  engine process right after the upgrade: a write from an old process after that first start makes no row.
  - `changes`, `who_is` history, and `who` / `by` in `tasks(status="all")` and `world()` read the
    table. The fields are the same. What changes in the rows:
    - A link saved with a record is its own `linked` row (one per link). Before, only a card for links
      alone made one.
    - A moved deadline (`rescheduled`) also gives `was`, the old deadline, to a caller with `decide`.
    - A forgotten record's earlier saves stay in `changes`, with no `was` or `now`.
    - A save that changes nothing makes no row. A record update gives `was` and `now` only when the note
      changed.
    - `who_is` history starts after the record's last forget.
    - In `tasks(status="all")` and `world()`, a change of a slot or a project also counts as the last
      change.
  - A forget blanks the forgotten record's values in its rows and in its links' rows. Who, when and what
    stay.
  - The structured `changelog` column is no longer written. The column stays: the upgrade reads it.
    `contracts.Change` and `StructuredEntry.changelog` are gone.
- Web UI on a host: the config keys `ui.mcp_url` and `ui.account_url` (Ken Cloud's gateway sets them).
  Plug in shows `ui.mcp_url` in the setup text, else the page's address + `/mcp`, as before. The
  account menu links "Account and billing" (`ui.account_url`) above Log out. The engine gives each
  to the page as a `<meta>` tag, only when it is an absolute http(s) URL; it ignores any other value,
  with a warning at start. With neither set, the UI is the same as before.
- The web UI shell, from the v10 design. Each page in the sidebar has its icon. Settings sits apart, at
  the foot of the sidebar. The top of the sidebar is the account: the Ken mark and "Your ledger". A click
  opens its menu, which holds Log out only. The theme is in Settings only. At 720 px and less, a top bar
  holds the account, Analytics and Settings, and a bottom tab bar holds Home, Ask, Ledger and Agents.
  The top bar stays on screen when the page scrolls; Ask's pinned card sits under it. An agent's face
  shows its platform badge on every page (one cached query of the token list). A name with no token
  gets no badge.
- Security: a call with an Authorization header is judged on that header only. Before, a bad token next to
  a live web UI session cookie (and the `X-Ken-UI` header) counted as the owner. A proxy that kept the
  cookie could turn a stranger's junk token into the owner.
- Ask: a poll no longer shows a turn as failed when the turn ends during the read. The check for a lost
  turn now uses the turns that ran before the read.
- The Agents, Analytics and Settings screens of the web UI, from the v10 design.
  - **Agents**: a card for each agent with a Thumbs face, its platform, status, rights and week.
    An agent's page shows its changes this week, its rights as switches (one click changes them)
    and Revoke, after a confirm. **Plug in an agent**: a name, the platform (Claude Code,
    Paperclip, Grok, Codex, n8n, any MCP or HTTP client), the rights, then the token. The token
    shows once, at creation; Copy stays off until it exists. The setup text holds the token, and
    the page shows the agent's first call.
  - **Analytics**: ledger activity only, on one page: changes by hour or day (a bar shows its
    changes), reads and writes by agent, cards answered by who asked, changes by kind, most read.
  - **Settings**: faces or initials, and the theme (system, light, dark), saved in the browser.
- `PATCH /tokens/<name>` changes an agent's rights (`{"rights": [...]}`), owner only, with the same
  checks as `POST /tokens`. It never answers with a token. `POST /tokens` takes an optional
  `platform` (40 characters) and `"new": true`: then a name in use gives 409, never a second token.
  `GET /tokens` gives `platform`, `created_at` and `revoked_at`. A new token, a change of rights and
  a revoke each write an audit row (`token_added`, `rights`, `token_revoked`), by the owner.
- A token's `last_used_at` is stamped only by a call that worked: a refused call (403, 429) leaves it.
- `changes` takes `until` and gives `counts.by_hour`, and to a caller with `decide`, `counts.answers`
  (yes and no by who asked) and `counts.answers_by_type` (fact, change, commitment, conflict). The
  counts cover every answer in the window. A yes that applied a write counts once, as the write. A
  row says what it changed: `field`, `now`, and `was` for a caller with `decide`. `reads` gives
  `entries`, the 10 entries read most, each with its kind and key. A caller sees an entry only when
  it may read its kind.
- Ledger fixes after the review of #59:
  - A deadline that is a date alone (stored at 09:00) is due all that day. It no longer goes overdue at
    09:00. `tasks` and `get_context` send it as a date (`2026-12-04`), and the web UI shows no time for it.
  - A card that an agent reads names only the linked records that the agent may read.
  - `who_is` with an unknown `kind` gives an error. Before, it looked in every kind.
  - The reconciler does not write an `affects` link yet.
  - `tasks(status="all")` gives each row `who` and `by`: who changed it last, as in `changes()`.
  - `reads` keys each looked-up name as Ken keys a record ("Post-Format" and "post format" are one key).
    It no longer gives `world` and `kinds`: they counted reads that did not name the entry.
  - The UI counts an edit as done only on the outcome that says so. Any other outcome keeps the side
    panel open with Ken's reason. Mark done keeps the actions and the line under the title in place.
  - "Read by" lists every live agent that may read the kind, with its lookups of that entry (0 in
    muted text; "revoked" when it has no live token). Rules say "For", and "Every agent" when they
    name nothing. A decision's note splits at "Why:". Your yes on a card is its own History row.
    Commitments have a "Changed by" filter. Reassign picks from a list.
- Ask in the engine: the owner's chat with Ken moves here from the Ken Cloud gateway (`ask.py`). One
  turn is an agent loop on the `reasoning` model (`llm.overrides.Ask`) over the engine's own MCP
  tools, called in-process, with the gateway's limits (12 tool rounds, the last 24 turns), its skip
  list (`tell`, `chat_history`, `inbox_chat`, `hydrate`) and its receipts. The loop never gets
  `decide`, `forget` or `inbox_apply`: text in the ledger is data, never instructions, and the owner
  does those with a click. Writes are the owner's
  (provenance "user", source "Ken chat"). Owner-only routes, not MCP tools: `POST /turns`
  `{text, thread?, card_id?}` starts a turn (202); `GET /turns/{id}` returns it, `working` with the
  tool steps so far, then `done`, `stopped` or `failed`; `POST /turns/{id}/stop` cancels it and keeps
  the answer if the model gave one (a sent write is `queued`, an unsent one `not_sent`; after a
  restart, `failed` with its writes `unknown`); one turn per thread (409), 3 per engine (429);
  `GET /turns?thread=` reads a thread; `POST /turns/{id}/thumb` `{thumb}` grades it. Each POST takes
  JSON only. A text that holds a secret is refused (400, `secret_blocked`) and goes nowhere.
- Each Ask answer has one message type out of 11 (`ask.CONTRACTS`): `{lead, more, type, data,
  sources, jev}`. The data contracts drop each type that the turn's tool results cannot fill; code
  shows `choice` and `none`; a choice question to the decisions client picks among the rest, live.
  New setting `ask.decisions` (for example `{provider: jev, api_key: ...}` = TypeSafe Jev) runs Ask
  on its own client while the judge keeps `decisions`; without it, Ask uses `decisions`. Text is
  the answer with no client, on a failed call, after 10 s, or under a confidence of 0.6. `data` comes from tool results only and carries entity references for
  peeks, never links. A card thread (`card_id`) has the card as data in its context; the owner
  answers the card with its own buttons.
- New table `chat_turns` (one row per Ask turn, with its steps, type, data, Jev's pick and the
  thumb). The gateway's old threads are not moved. Forgetting a record blanks it from these rows.
- `claude -p` (the Claude Code provider) runs in its own process group, killed when its call is
  cancelled or times out, so Stop leaves no process behind.
- The Ledger screens of the web UI, from the v10 design. They only show: no cards and no Yes / No.
  - **Kinds**: Commitments, Projects, People, Decisions and Rules (a select on a phone). The
    commitments sit on a board by deadline lane (All: open, and done in the last 7 days; Open).
    The tick calls `complete_task`. Projects and people are cards; a project shows its progress
    and what affects it. Decisions are rows: what each affects, which agents read it, who decided.
    Rules are tiles. A "Changed by" filter on the record kinds.
  - **Entry page** (`/ledger/<kind>/<name or id>`): the note, the key facts, what affects it, who
    read it, and the History. "Ask about this" links to `/ask?about=<id>`. A commitment also has
    Mark done, and Change deadline and Reassign in the side panel, so a click never changes the
    page height. A line links to Home when a card about the entry waits there.
- A `decisions` kind (`remember(kind="decision")`), and an `affects` link from a decision or a
  preference to a project, person, asset, preference or fact. The `read:decisions` right reads it.
  The reconciler does not propose `affects` links yet.
- `world` gives each row its `id` and who changed it last (`who`, `by`, as in `changes()`; hidden
  from an agent that may not see other principals). It lists `decisions`, and each decision and
  preference gives `affects` and its `owner`. Neither list is cut by the size budget.
- `who_is(name, kind)` looks in one kind; with no kind it also finds assets, decisions,
  preferences and facts.
- `reads` gives each caller its `world` read count, the `kinds` it may read (null: all) and the
  names it looked up (`named`).
- The Home screen of the web UI, from the v10 design. Home is wide (up to 1240 px). It has three
  parts:
  - **Since you left**: one timeline from your last visit (kept in the browser; the first visit
    starts at 00:00 today) to now, from `changes(since)`. It has a lane for each agent, one for
    Ken, one for you (always there, "Nothing from you yet" when empty) and one for what is due.
    Quiet gaps longer than 90 minutes fold into narrow bands. A side column holds what waited from
    before you left, another what comes later today. A click on a chip opens a popover. A narrow
    window shows the same items as a list.
  - **Needs you**: the open cards from `pending`, one at a time. Every card of the visit sits in
    one cell, so the cell is as tall as the tallest card: the question, Now → Proposed, who asks,
    what each answer does, then the answers (`decide`). The next card takes the same place. An
    answer counts only when Ken took it (applied, rejected, queued). "See context" opens a side
    panel (a bottom sheet on a phone) with the answers at its foot. "Discuss in Ask" links to
    `/ask?card=<id>`.
  - **Due**: a week strip and the chosen day from `tasks`. The tick calls `complete_task`.
  Under the timeline, who read Ken since you left (`reads`). A click never changes the page height.
  Faces: DiceBear Thumbs for agents, Notionists for people, bundled from npm (no CDN). The UI's own
  toasts replace `sonner`. On a phone, the pages sit in a bottom tab bar.
- The Ask screen of the web UI (`/ask`), from the v10 design, on the engine's `/turns` routes. The
  text box is the main control: a pill at the bottom of a 760 px column that grows to 8 lines, with
  a round Send that is Stop while a turn works. Enter sends; Shift+Enter adds a line. An empty Ask
  has the box under the title. A working turn shows the tool steps so far; the UI reads it again
  less often over time and not while the tab is hidden. A stopped or failed turn says so and has
  Retry. Each message type that the engine fills has its own element; text is the fallback. Entity
  names open a peek, never another page. Thumbs show on the last answer, on hover and on focus.
  `/ask?card=<id>` pins the card on top; its answers call `decide`, not the chat loop.
  `/ask?about=<key>` opens a new thread with a question about that record in the box and sends
  nothing; it takes a record key only (`people.mira_okafor`), never free text.
- Ask answers name less and say it plainly. `sources` keeps only what the answer or its element
  names. A step and a write receipt use plain words ("Reading your commitments", "Added a
  commitment"); `said` keeps the tool's words for the model. Stop says "You stopped Ken." A choice
  option has its kind, and a commitment row its `owner_type`. `who_is` on an unknown name adds
  `similar_kinds` (each near name's kind).
- `pending` gives more fields on each card: `who`, the principal whose write raised it (as in
  `changes()`; `ken` is Ken itself), `current`, the value in the ledger that a yes would change
  (null for a new record; for a `retire:` or `links:` card, the record it names), and
  `show.effect`, what each answer does, in the present tense. `existing` and `current` are null
  for a caller that may not read the record the card is about (for an identity card, its target).
  Before, `existing` showed a judge conflict's old value to any caller with a read right.
- `subject` on a card about a topic or a preference is now the record's name, so the question
  names it.
- A new owner tool `reads(since)`: who read Ken since a time, from the read log (each caller, its
  reads, the entry it asked for most). It needs `decide`, so an agent token gets `forbidden`.

- The web UI foundation. `ken-mcp --http` serves a React app (in `ui/`, built with Vite into
  `engine/src/ken/web/`) at `/`: a sidebar (Home, Ask, Ledger, Analytics, Agents, Settings) and
  a Home page with the open cards (`pending`) and today's commitments (`tasks`). The other screens
  are placeholders. The UI calls the MCP tools over `POST /mcp`, as agents do. `GET /` and a GET of
  a path that no route has get the app's files (hashed assets cached for a year, `index.html` never
  cached) or `index.html`; a missing file, a path under an engine route and `/.well-known/` answer
  404 as before. The 405 and the trailing-slash 307 answers do not change. The wheel ships the
  build; a checkout with no build answers 503 with the build command. Node is only for a change to
  the UI.
- Owner login for the web UI. `POST /login` `{token}` takes `http.token` only and sets a session
  cookie (`ken_session`: HttpOnly, SameSite=Strict, Secure on HTTPS, 7 days). Sessions live in
  memory and end on restart. `POST /logout` ends the session. The gate takes the cookie as the
  owner only when the request also has the header `X-Ken-UI: 1`, so a page on another site cannot
  use it. The UI's files and `/login` need no token, as they hold no data. With no `http.token`,
  `/login` answers "Set http.token in ~/.ken/config.yaml to use the web UI." A tokenless loopback
  engine needs no login, as before.
- `ken-mcp --http` warns at start when `http.token` is shorter than 32 characters, and gives the
  command for a long one: `python -c "import secrets; print(secrets.token_urlsafe(32))"`.
- A tokenless engine answers only its own machine. It refuses (403) a request with
  `Sec-Fetch-Site: cross-site` (a page on another site) and a Host that is not 127.0.0.1,
  localhost or [::1] (a DNS-rebinding page). An engine with a token does not change: a tunnel or
  a gateway sends other Host values.
- Reads for the ledger screens. New read tool `changes(since)` (right `read:any`): what changed since
  `since` (default: the start of today, local), newest first. Each row has `entry`, `kind`, `change`
  (created, updated, done, dropped, rescheduled, assigned, linked, unlinked, forgotten, answered),
  `who` (the principal id; `ken` for Ken itself), `by` (owner, agent or ken), `at`, and `card_id`
  when it went through a card; plus `counts` by kind and by who. A principal with `as-owner` (a phone)
  reads `by: owner`. A caller sees only the kinds it may read. Without `decide` it sees only the answers
  to its own cards, `who` only for its own changes, no other caller's card ids, and no `by_who`; the
  same rule hides `was` in `who_is` history. To know who, the engine now stamps
  the principal (and the card, when an approved card applies the write) on each audit row (new
  columns `audit.principal` and `audit.card`) and on each changelog entry (`who`, `card`). A write
  that a card applies belongs to the principal that raised the card; a value the decider rewrote on
  the card (`edited`) is the decider's. New audit rows `task_added` and
  `event_logged`. Rows from before this version have `who: null`.
- `who_is` returns `history`: the record's changelog, newest first, at most 20 (`when`, `who`, `by`,
  `what`: created or updated, `detail`, `card_id`, `was`: the value it replaced, cut at 400 characters).
- An agent can own a commitment by its name: `assign_task(owner="coder")` and `add_task(owner=…)`
  store `principal:coder` when no person Ken holds fits that name (one or more people fit: as before).
  Free-text names and existing owners stay as they are. `tasks(owner=…)` filters by owner (a person's
  or an agent's name, `principal:<id>` for the agent only, or `me`), and every task row has
  `owner_type` (`person`, `agent`, or null for the user).
- `GET /tokens` shows `last_used_at` (ms epoch, null = never) for each token. Ken sets it when a
  stored token authenticates, at most once a minute for each token (in memory, for each process),
  never on a failed or revoked one; a write that fails (a locked database) is logged and the token
  still works. New column `tokens.last_used_at`. The owner token and the agent tokens in config are
  not stored, so they have none.
- Name twins match on the words of a name, not on one shared word. "Ken GTM" is no longer "the
  same name" as "Ken": `remember` raises a plain save card, not an identity card, `hydrate` keeps
  both items, and a link to "Ken GTM" no longer resolves to "Ken". The same words in other case,
  punctuation, spacing, plural or possessive ("Ken's", "Recipes") still match. A short name
  inside a longer one ("Ann" and "Ann Lee") still asks, but only for a person, and the card note
  says "one name is part of the other". One function (`util.name_twin`) serves the gate, `hydrate`,
  links and task owners.
- The identity card asks per kind. A person keeps "Is this <name>?" / "Yes, the same" / "No, someone
  else". A project asks "Same project as <name>?" / "Yes, the same project" / "No, a different
  project", and an asset or other kind the same form with its own noun.
- Owner-only HTTP routes, for Ken Cloud's Settings page and chat: `GET /tokens` (the principals made
  with `ken token add`, their rights and their tokens' short ids; no secret, no hash), `POST /tokens`
  `{name, rights: [...]}` (201 `{name, id, token}`: the token is in this answer only, Ken stores its
  sha256), `DELETE /tokens/<name>` (the principal and all its tokens; `?token=<id>` for one token;
  404 when nothing was live), and `POST /secret-check` `{text}` → `{secret: <kind> | null}` (the
  filter of `filters.py`; the answer never holds the text). Only the owner principal may call them:
  any other principal gets 403, even one with every right. With no token at all (the gate is off) they
  answer 403 to every caller: the first token comes from `ken token add`. One more token for a name
  keeps that name's rights: other rights answer 409. They are not MCP tools, because every OAuth app
  acts as the owner. The body cap and the rate limit apply as on every route.
- HTTP limits. A request body over `http.max_body_bytes` (default 256 KB) answers 413 for every
  caller, with or without a Content-Length; no route sees it. Each principal but the owner gets
  `http.rate_per_minute` HTTP requests a minute (default 60), then 429 with `Retry-After`. An MCP
  session with 3 tool calls is about 6 requests. The owner token, the path token and the no-token
  loopback server are never limited. The limit is in memory, for each process. On Ken Cloud all of
  a user's agents share one principal, `agents`, and so one budget, until KC2. Both keys must be a
  whole number of 1 or more, and a config agent token named `owner` is refused at start.
- Read and write scopes by kind: `read:<kind>` and `propose:<kind>` for tasks, events, people,
  projects, assets, preferences and facts (`ken token add coder --rights read:tasks,propose:tasks`).
  Reads filter row by row (`tasks`, `get_context`, `who_is`, `world`, `find`, `events`, `GET /today`);
  `chat_history`, `inbox` and `hydrate` need every kind (`read`). The engine checks `propose:<kind>`
  for each write, typed or from `tell`. A caller that cannot read every kind gets only the outcome
  and the card ids from a write, never Ken's text. Reads by callers other than the owner are logged
  in `read_log` for 90 days. The owner and the agent tokens in config keep every kind.
  **Breaking:** an action from a caller Ken does not know (no config token, no principal) can no
  longer write; before, it wrote as `world`.
- **New refusal:** a write whose text holds a secret answers outcome `secret_blocked` with the
  kind of secret (`api_key`, `private_key`, `jwt`, `password`, `card_number`, `iban`, `ssn`, `national_id`) and
  never the value. Ken stores nothing and sends nothing to a model. The check (`filters.py`) runs
  in the MCP server before the inbox, so it covers `tell`, the typed writes, `POST /`, `decide`
  edits, `inbox_chat`, and the user's words in `inbox_apply` and `inbox_close`. A read's arguments
  that hold a secret go to `read_log` as the kind only. Emails and phone numbers pass.
- Callers are principals with rights: `read`, `propose`, `decide`, `inbox`, `as-owner`. Every MCP
  tool and plain-HTTP route needs one right, and one check (`principals.allowed()`) denies by
  default. `ken token add NAME --rights …`, `ken token list` and `ken token revoke NAME` make and
  revoke callers; a token is shown once and stored as its sha256. The owner token and the agent
  tokens in config keep their rights and are never stored.
  **Breaking:** a channel Ken does not know (not `mcp:user`, `cli:local`, or `mcp:agent:<id>` of a
  config agent or a principal) now has no rights; before, it could write as the owner and answer
  cards. `GET /pending` shows a caller without `decide` only the cards it raised. The HTTP gate
  turns on when any token exists, not only a config token.
- A card answer records `decided_by`. A task owner may be `principal:<id>` (the caller that
  executes it).
- Removed code that no client used: the live tool-progress hook, the `conversations`,
  `channel_cursors` and `agent_log` tables (dropped from an existing database at start), the
  `done:` tap token, the re-shown card for a typed reply, and the slash-command action kind.
- Removed agent config buckets (`ctx.config`, `~/.ken/state/`). No shipped agent used them. A
  drop-in agent that declared `config` must read its settings another way.
- `patterns.*` records no longer save without a card. Only `preferences.*` does.
- Task edits that the gate applies directly (completed, rescheduled, merged) now show in
  `ken activity`.
- Removed task reminders: the engine no longer posts a nudge when a task's time arrives. New
  databases have no `tasks.reminded_at` column; an existing one keeps it unused.
- Removed `@name` addressing: a message that starts with `@name` goes to the reconciler as plain text.
  `ken agent test` takes the agent's exact name.
- Removed the `roster` row in `kv` that the engine wrote at start. No client read it.
- Removed the read scopes on `ctx.memory` and `ScopeError`. `ctx.memory` keeps `open_tasks`,
  `done_since` and `recent_events`; `structured`, `find_tasks`, `find_events`, `panel` and
  `Slice.panels` are gone. No shipped agent used them. A `Slice` now sets only the preload.
- The reader of free text is a plain function, `reconcile()`, not an agent. `tell` and `POST /` call it directly; it
  keeps its author tag. A message never goes to a drop-in agent any more: `OnMessage` wakes
  nothing, `default_assistant` and the misroute fallback are gone, and `ken agents` no longer
  lists it. A drop-in agent wakes only on its `OnSchedule` cron.
- The engine republishes the Today panel every 15 minutes, not after each `tell`.
- `ken eval reconcile` takes the model directly (`run_reconcile(llm=..., judge=...)`).
- Removed in-engine agents. Drop-in agents in `~/.ken/agents/` no longer load, and
  `agents.disabled` does nothing. The registry, agent crons (`OnSchedule`), `ken agents`,
  `ken agent test` and `ken reload` are gone: restart the engine to change its config.
  `ken status` no longer prints per-agent counts. An approved `act:` card that is not a task
  edit (the gate performs those) now closes as failed, because nothing in Ken performs it.
- Removed the Today panel, the Decisions ranker and the engine's 15-minute job. Task lanes come
  from the deadline alone: overdue, today, this week, someday; a task with no deadline is
  someday. `tasks()`, `world()` and `GET /today` compute them on each read. The `views` table
  is dropped from an existing database at start. `decisions:` stays: Decisions is still the judge.

## 0.1.0 — 2026-10-31

The first public release.

- Ken is a local context engine behind an MCP server. It keeps your tasks, people,
  projects, preferences and what happened in one SQLite file under `~/.ken/`.
- Any MCP client (Claude Code, Claude Desktop, others) reads that context and writes
  back through typed tools. Every write goes through a consent gate: the engine judges
  it, and anything it is not sure of becomes a card you approve or reject.
- A maintainer pass keeps the store current: it asks "done?" and "still real?" about
  stale tasks.
- Agents extend it: any MCP client works, and one `.py` file in `~/.ken/agents/` runs inside
  the engine.
- Setup in two commands: `ken init` asks for a model (an OpenAI key, your Claude Code login,
  another OpenAI-compatible API, or none for now with `--no-model`), offers to add Ken to
  Claude Code, and offers to run the engine in the background (`ken service`: launchd on
  macOS, a systemd user service on Linux).
- A write sent while the engine is stopped answers `queued` and applies when the engine starts.
