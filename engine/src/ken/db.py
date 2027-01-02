"""SQLite — the store and the interface bus.

One file, WAL mode, in ~/.ken. Async via aiosqlite. This module owns the schema
and the connection; every other module reads and writes through it. The same
file carries the domain stores *and* the outbox/inbox — so an interface only has
to share this file, never call the engine. (ARCHITECTURE.md)
"""
from __future__ import annotations

import asyncio
import functools
import json
import logging
import os
import re
import sqlite3
import time
from contextlib import asynccontextmanager, closing, contextmanager
from contextvars import ContextVar
from datetime import datetime
from pathlib import Path

try:
    import fcntl  # POSIX only; the engine lock degrades to a no-op without it
except ImportError:                       # pragma: no cover — non-POSIX (e.g. Windows)
    fcntl = None                          # type: ignore[assignment]

import aiosqlite

from .util import new_id, now_ms

DEFAULT_HOME = "~/.ken"
_DB_PATH: Path | None = None
_log = logging.getLogger("ken.db")

# who a write belongs to, for changes() and an entry's history: the principal id of the inbound
# action being applied ('' = Ken's own pass), and the card it went through. The engine sets WHO for
# each action; the gate sets both while an approved card applies (WHO = the principal that raised it).
# audit() and the structured changelog stamp them on every row they write.
WHO: ContextVar[str] = ContextVar("ken_who", default="")
CARD: ContextVar[str] = ContextVar("ken_card", default="")
# the provenance and the evidence (json) of the write being applied: the gate sets it, each change row keeps it
WHY: ContextVar[tuple[str | None, str | None]] = ContextVar("ken_why", default=(None, None))
# when the writes in a block HAPPENED (a dated write's `at`, ms epoch); None = when they commit. See at().
AT: ContextVar[int | None] = ContextVar("ken_at", default=None)
# the inbox seq of the action the engine's pump runs now: the pump runs the inbox in order, so every action up
# to it has run (a forget blanks their text, store._unsay); None = not under the pump
RUN: ContextVar[int | None] = ContextVar("ken_run", default=None)
# a copy of the database that get_db() opens instead (store.as_of: the ledger as it was at a time)
SNAPSHOT: ContextVar[Path | None] = ContextVar("ken_snapshot", default=None)
# the author tag of Ken's own writes (the reconciler, a typed write, the gate's own cards, the maintainer):
# pending.author and outbox.author, an audit line ("by ken: added") and a record's save note ("proposed by ken")
KEN = "ken"
_KEN_WAS = "kip"                          # the tag before: _retag renames it once in each database


@contextmanager
def at(ms: int | None):
    """The writes in this block happened at `ms`: their change rows' valid_from, and the times a record keeps
    (a commitment's changed_at and completed_at, a record's updated_at). None = when they commit."""
    tok = AT.set(ms)
    try:
        yield
    finally:
        AT.reset(tok)

# the fields of each ledger table that a change row records, as stored. The times Ken keeps for itself
# (created_at, changed_at, completed_at, updated_at) and the old structured changelog are not facts of a
# record. A link or a dependency is all key: [src, rel, dst] or [task, depends_on].
FIELDS = {
    "tasks": ("text", "status", "deadline", "slot_start", "slot_minutes", "slot_by", "drop_reason", "project",
              "owner", "provenance", "evidence"),
    "events": ("summary", "at", "until", "provenance", "evidence"),
    "structured": ("subject", "content", "confidence", "provenance", "evidence", "url"),
    "links": ("evidence",),
    "task_deps": (),
}

SCHEMA = """
PRAGMA journal_mode = WAL;

-- the nouns ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tasks (
  id            TEXT PRIMARY KEY,
  text          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open',   -- open | done | dropped
  deadline      INTEGER,                        -- by when (ms epoch); a date alone is stored as 09:00
  slot_start    INTEGER,                        -- when the user works on it (ms epoch), with slot_minutes
  slot_minutes  INTEGER,                        -- how long that slot lasts; NULL with slot_start = no slot
  slot_by       TEXT,                           -- who set the slot: user (by hand, held from agents) | agent
  completed_at  INTEGER,                        -- when it was closed: done or dropped (NULL while open)
  drop_reason   TEXT,                           -- why it was discarded (status 'dropped' only)
  project       TEXT,                           -- the structured kind of its project (NULL = none)
  owner         TEXT,                           -- who does it: NULL = the user, else people.<slug> or a name as given
  changed_at    INTEGER,                        -- when its state last changed (a write's `at`, else write time)
  provenance    TEXT NOT NULL,
  evidence      TEXT,                            -- json: [{ref, source}] behind the task
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  summary     TEXT NOT NULL,
  at          INTEGER NOT NULL,
  provenance  TEXT NOT NULL,
  evidence    TEXT                              -- json: [{ref, source}] behind the event
);

-- the maintained structured layer: evidence-backed, versioned
CREATE TABLE IF NOT EXISTS structured (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,                  -- namespaced, e.g. patterns.recovery
  subject     TEXT NOT NULL,
  content     TEXT NOT NULL,
  evidence    TEXT,                            -- json: [{ref, source}]
  confidence  REAL NOT NULL DEFAULT 0.5,
  provenance  TEXT NOT NULL,
  changelog   TEXT,                            -- json: [{at, by, note}]; no longer written (see changes)
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_structured_kind ON structured(kind);

-- explicit links between records: one hop, both directions, a closed `rel` list. Not a graph:
-- get_context follows exactly one hop from what it already found. Written only by the gate.
CREATE TABLE IF NOT EXISTS links (
  src       TEXT NOT NULL,                    -- the record that holds the link (a structured id)
  dst       TEXT NOT NULL,                    -- the record it points to
  rel       TEXT NOT NULL,                    -- member | owner | part_of | client | affects (`asset` is stored as part_of)
  evidence  TEXT,                             -- json: [{ref, source}]
  at        INTEGER NOT NULL,
  PRIMARY KEY (src, dst, rel)
);
CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst);

-- task A waits on task B: one row per dependency. Blocked = some dependency still open.
CREATE TABLE IF NOT EXISTS task_deps (
  task        TEXT NOT NULL,                  -- the waiting task
  depends_on  TEXT NOT NULL,                  -- the task it waits on
  at          INTEGER NOT NULL,
  PRIMARY KEY (task, depends_on)
);

-- the ledger's history: one row per committed write to tasks, events, structured, links or task_deps,
-- written in the same transaction as the write. Append-only, but a forget blanks the forgotten record's
-- values (diff and evidence); who, when and what stay.
CREATE TABLE IF NOT EXISTS changes (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,  -- the order of the writes
  tbl         TEXT NOT NULL,                      -- tasks | events | structured | links | task_deps
  record      TEXT NOT NULL,                      -- the row's id; a link or a dependency: its key as json (FIELDS)
  op          TEXT NOT NULL,                      -- created | updated | deleted
  diff        TEXT NOT NULL,                      -- json {field: [was, now]}: the fields that changed, as stored
  principal   TEXT,                               -- who the write belongs to (WHO): '' = Ken; NULL = not known
  card        TEXT,                               -- the card it went through (CARD), if any
  provenance  TEXT,                               -- the write's provenance (WHY): user_stated | ... | world
  evidence    TEXT,                               -- json [{ref, source}]: the evidence the write came with (WHY)
  note        TEXT,                               -- how a record's save came about ("approved by you; proposed by ken")
  at          INTEGER NOT NULL,                   -- when it was committed (ms epoch)
  valid_from  INTEGER                             -- when it became true: a dated write's `at`, else `at`.
                                                  -- NULL on rows from before this column: read as `at`
);
CREATE INDEX IF NOT EXISTS idx_changes_at ON changes(at);
CREATE INDEX IF NOT EXISTS idx_changes_record ON changes(tbl, record);

-- outbox: the renderable log. the same renderable id may recur (versions).
CREATE TABLE IF NOT EXISTS outbox (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL,               -- stable renderable id
  conversation_id TEXT NOT NULL,
  kind            TEXT NOT NULL,               -- advice | ask
  author          TEXT NOT NULL,
  body            TEXT NOT NULL,               -- json
  actions         TEXT,                        -- json: [{label, token}]
  at              INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_conv ON outbox(conversation_id, seq);

-- inbox: user actions, normalized by the interface
CREATE TABLE IF NOT EXISTS inbox (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  kind            TEXT NOT NULL,               -- message | action_response | tool
  channel         TEXT NOT NULL,               -- opaque handle {interface}:{address}
  text            TEXT,
  token           TEXT,
  anchor          TEXT,                         -- renderable id replied to
  at              INTEGER NOT NULL,
  handled         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_inbox_unhandled ON inbox(handled, seq);
CREATE INDEX IF NOT EXISTS idx_inbox_conv ON inbox(conversation_id, seq);

-- audited drops and notable engine events (a drop is never a silent continue)
CREATE TABLE IF NOT EXISTS audit (
  id      TEXT PRIMARY KEY,
  kind    TEXT NOT NULL,                       -- e.g. drop, agent_run
  ref     TEXT,
  reason  TEXT,
  at      INTEGER NOT NULL,
  principal TEXT,                              -- who the write belongs to (WHO): '' = Ken; NULL = before it was kept
  card    TEXT                                 -- the card it went through (CARD), if any
);

-- consent asks awaiting a yes/no. each ask has a STABLE id; the tap token carries
-- that id, so a tap always resolves the exact question the card showed — never a
-- newer, unseen one. the single applier writes a row here when the toll is 'ask'
-- and, on approval, deletes it in the same transaction as the write.
CREATE TABLE IF NOT EXISTS pending (
  ask_id          TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  kind            TEXT NOT NULL,               -- the target, e.g. goals.race
  content         TEXT NOT NULL,
  evidence        TEXT,                         -- json: [{ref, source}]
  author          TEXT NOT NULL,               -- the proposing agent
  origin          TEXT,                         -- why the ask was raised: consent-stakes | judge-conflict | identity
  existing_snapshot TEXT,                       -- json snapshot of the belief being replaced (conflicts)
  at              INTEGER,                       -- a task ask carries its scheduled time here (belief asks: NULL)
  ask_type        TEXT,                          -- 'task' | 'belief' | 'retire' | 'act' — how resolve applies it (unambiguous, not a kind prefix)
  meta            TEXT,                          -- json: an act proposal's arguments
  created_at      INTEGER NOT NULL
);
-- at most one open ask per (conversation, target): the dedup / supersede lookup
CREATE INDEX IF NOT EXISTS idx_pending_target ON pending(conversation_id, kind);

-- the callers made with `ken token add` or an agent card (principals.py) and their tokens, as sha256 only. The
-- owner and the agent tokens in config are never stored here.
CREATE TABLE IF NOT EXISTS principals (
  id          TEXT PRIMARY KEY,
  rights      TEXT NOT NULL,                   -- json: ["read", "propose", ...]
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER,
  platform    TEXT,                            -- where it runs ("Claude Code"), set when it is made
  paused_at   INTEGER,                         -- when the owner paused it: its tokens are refused until Resume
  proposed_by TEXT,                            -- an agent from a card (propose_agent): the principal that proposed it
  card        TEXT,                            -- the card the owner said yes to
  claimed_at  INTEGER                          -- when its proposer took its one token (claim_agent); NULL = not yet
);
CREATE TABLE IF NOT EXISTS tokens (
  hash        TEXT PRIMARY KEY,                -- sha256 of the token
  principal   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER,
  last_used_at INTEGER                         -- when it last authenticated (at most once a minute)
);

-- OAuth sign-in (oauth.py): the apps that registered, and the grants the owner allowed on the consent page.
-- A grant's tokens are kept as sha256 only. It names one principal: 'owner', or an agent with `token` = the hash
-- of that agent's row in `tokens`, so that row's revoke, pause and last use are the grant's own.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id   TEXT PRIMARY KEY,
  info        TEXT NOT NULL,                   -- json: the registration (OAuthClientInformationFull)
  created_at  INTEGER NOT NULL,                -- seconds
  used        INTEGER NOT NULL DEFAULT 0       -- 1 = the owner allowed it once: it is kept
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash        TEXT PRIMARY KEY,                -- sha256 of the access or refresh token
  kind        TEXT NOT NULL,                   -- access | refresh
  client_id   TEXT NOT NULL,
  principal   TEXT NOT NULL,                   -- 'owner' or an agent's id
  token       TEXT NOT NULL,                   -- an agent: the hash of its token row; the owner: of http.token
  scopes      TEXT NOT NULL,
  expires_at  INTEGER NOT NULL                 -- seconds
);

-- what each caller other than the owner read: one row per tool call or route, kept 90 days
CREATE TABLE IF NOT EXISTS read_log (
  principal   TEXT NOT NULL,
  what        TEXT NOT NULL,                   -- the tool or the route
  args        TEXT,                            -- json, cut at 500 characters
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_read_log_at ON read_log(at);

-- key/value: connector cursors, migration flags
CREATE TABLE IF NOT EXISTS kv (
  key         TEXT PRIMARY KEY,
  value       TEXT,
  updated_at  INTEGER NOT NULL
);

-- counters for observability: the tick heartbeat (read by `ken status`)
CREATE TABLE IF NOT EXISTS stats (
  name        TEXT PRIMARY KEY,
  count       INTEGER NOT NULL DEFAULT 0,
  last_at     INTEGER
);

-- the Dreamer's Inbox: what one night found that needs the user (ask) or is worth a look
-- (look). The whole item is `body` JSON; `outcome` is how it closed (the user's quick answer,
-- their own words, or "expired" after a week), which the next night reads so it never asks twice.
CREATE TABLE IF NOT EXISTS dream_items (
  id         TEXT PRIMARY KEY,
  night      TEXT NOT NULL,            -- local date of the run, YYYY-MM-DD
  kind       TEXT NOT NULL,            -- ask | look
  body       TEXT NOT NULL,            -- {title, preview, body[], evidence[], quick[], why_now}
  status     TEXT NOT NULL DEFAULT 'open',   -- open | closed
  outcome    TEXT,
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dream_items_status ON dream_items(status, created_at);

-- Ask (ask.py): the owner's chat with Ken, one row per turn. thread = 'chat', a key the client picks,
-- or 'card:<card id>'. Read and written only through the owner's /turns routes.
CREATE TABLE IF NOT EXISTS chat_turns (
  id        TEXT PRIMARY KEY,
  thread    TEXT NOT NULL,
  card_id   TEXT,                            -- the card a card thread is about
  text      TEXT NOT NULL,                   -- what the owner asked
  status    TEXT NOT NULL,                   -- working | done | stopped | failed
  steps     TEXT NOT NULL DEFAULT '[]',      -- json: the tools Ken called; a write with its receipt
  reply     TEXT,                            -- the model's whole answer (lead line, then paragraphs)
  type      TEXT,                            -- the message type shown (one of ask.CONTRACTS)
  data      TEXT,                            -- json: that type's data, from tool results only
  sources   TEXT,                            -- json: [{kind, name, id?}] the entities it read
  jev       TEXT,                            -- json: {pick, confidence, by, options}, or NULL
  thumb     TEXT,                            -- up | down | NULL: with jev, Jev's eval set
  unsearched INTEGER,                         -- 1: a forget took it out of the search index, for good
  at        INTEGER NOT NULL,
  done_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chat_turns_thread ON chat_turns(thread, at);
"""

# Full-text search (find, and Ask's recall of earlier turns): one FTS5 index over the text of commitments,
# events, records and Ask turns. Porter stems ("budgets" finds "budget"), bm25 ranks rare words higher.
# Contentless: it holds no copy of the text, only the index. In secure-delete mode, with PRAGMA secure_delete in
# every connection (get_db): a removed row's words leave the index and the file, so a forget forgets.
# Triggers keep it in step with each table, so no write path can skip it. `search_rows` names each indexed
# row: its table (src) and id (rid); its `n` is the row's rowid in `search`. An Ask turn with `unsearched` set
# (a forget: store._unchat) leaves the index for good: it has no `search_rows` row, so no trigger adds it again.
# Each source: (the columns whose change indexes a row again, the row's name, its body); {r} = new | old | the table.
SEARCHED = {
    "tasks": ("text, project", "{r}.text", "substr({r}.project, instr({r}.project, '.') + 1)"),
    "events": ("summary", "{r}.summary", "NULL"),
    "structured": ("kind, content", "substr({r}.kind, instr({r}.kind, '.') + 1)", "{r}.content"),
    "chat_turns": ("text, reply", "{r}.text", "{r}.reply"),
}
_FTS = "fts5(name, body, content='', tokenize='porter unicode61 remove_diacritics 2')"


def _search_schema() -> list[str]:
    """The index, its row names and the triggers on each source table. The trigger removes a row's old words
    with FTS5's 'delete' command, from the row's old values: the index holds no copy of them."""
    out = [f"CREATE VIRTUAL TABLE IF NOT EXISTS search USING {_FTS}",
           "CREATE TABLE IF NOT EXISTS search_rows (n INTEGER PRIMARY KEY, src TEXT NOT NULL, rid TEXT NOT NULL, UNIQUE (src, rid))",
           "INSERT INTO search (search, rank) VALUES ('secure-delete', 1)"]
    for t, (cols, name, body) in SEARCHED.items():
        row = f"FROM search_rows WHERE src='{t}' AND rid={{r}}.id"
        add = f"INSERT INTO search (rowid, name, body) SELECT n, {name}, {body} {row};"
        drop = f"INSERT INTO search (search, rowid, name, body) SELECT 'delete', n, {name}, {body} {row};"
        on = f"CREATE TRIGGER IF NOT EXISTS search_{t}"
        gone = f"{drop.format(r='old')} DELETE FROM search_rows WHERE src='{t}' AND rid=old.id; END"
        out += [f"{on}_add AFTER INSERT ON {t} BEGIN INSERT INTO search_rows (src, rid) VALUES ('{t}', new.id); "
                + add.format(r="new") + " END",
                f"{on}_edit AFTER UPDATE OF {cols} ON {t} BEGIN {drop.format(r='old')} {add.format(r='new')} END",
                f"{on}_drop AFTER DELETE ON {t} BEGIN {gone}"]
        if t == "chat_turns":                               # a forget takes a turn out for good (unsearched)
            out.append(f"{on}_hide AFTER UPDATE OF unsearched ON {t} WHEN new.unsearched IS NOT NULL BEGIN {gone}")
    return out


@functools.cache
def fts5() -> bool:
    """This SQLite has FTS5 with secure-delete (3.42 or newer). Checked once per process. Without it, find
    falls back to its word match and Ask does not search earlier turns."""
    try:
        with closing(sqlite3.connect(":memory:")) as c:
            c.execute(f"CREATE VIRTUAL TABLE probe USING {_FTS}")
            c.execute("INSERT INTO probe (probe, rank) VALUES ('secure-delete', 1)")
        return True
    except sqlite3.Error as exc:
        _log.error("Full-text search is off: SQLite %s has no FTS5 with secure-delete (it needs 3.42 or newer "
                   "built with FTS5): %s. find uses its slower word match, and Ask does not search earlier chats.",
                   sqlite3.sqlite_version, exc)
        return False


def home_dir() -> Path:
    """The data directory: ``KEN_HOME`` when set, else ``~/.ken``."""
    return Path(os.path.expanduser(os.environ.get("KEN_HOME") or DEFAULT_HOME))


def configure(path: str | None = None) -> Path:
    """Set the database file path. Creates the parent directory.

    Default is ``ken.db`` under ``home_dir()`` unless an explicit ``path`` is given."""
    global _DB_PATH
    if path is None:
        home = home_dir()
        path = home / "ken.db"
        home.mkdir(mode=0o700, parents=True, exist_ok=True)
        home.chmod(0o700)                 # ~/.ken holds keys and your data: owner only
    p = Path(os.path.expanduser(str(path)))
    p.parent.mkdir(parents=True, exist_ok=True)
    for f in (p, p.parent / "config.yaml"):  # tighten files an older version left 0644
        if f.exists():
            f.chmod(0o600)
    _DB_PATH = p
    return p


def db_path() -> Path:
    return _DB_PATH if _DB_PATH is not None else configure()



def backup_daily(keep: int = 7) -> Path | None:
    """One copy of ken.db a day, in backups/ next to it (ken-daily-YYYY-MM-DD.db), the newest
    `keep` kept. The file name is the day stamp: no copy for today → make one. It sits on the
    same disk: it guards against a bad write or a bad upgrade, not against a dead disk."""
    src = db_path()
    if not src.exists():
        return None
    out = src.parent / "backups" / f"ken-daily-{datetime.now():%Y-%m-%d}.db"  # noqa: DTZ005 — local day
    if out.exists():
        return None
    out.parent.mkdir(mode=0o700, exist_ok=True)
    tmp = out.with_suffix(".tmp")
    tmp.unlink(missing_ok=True)
    with closing(sqlite3.connect(src)) as a, closing(sqlite3.connect(tmp)) as b:
        a.backup(b)                       # a consistent copy while the engine writes
    tmp.chmod(0o600)
    tmp.replace(out)                      # a half copy never carries today's name
    for old in sorted(out.parent.glob("ken-daily-*.db"))[:-keep]:
        old.unlink()
    return out

# ── engine singleton lock ────────────────────────────────────────────────────
# Exactly one engine may tick a given ~/.ken at a time (two would double-drain the
# inbox). An `flock` on this file enforces it: the holder keeps the fd for its whole
# life, and the OS releases the lock the instant that process exits — crash included —
# which is the race-free "is the engine alive?" signal a heartbeat can't give (a busy
# engine still holds the lock; a dead one has already released it).
# Both calls fail OPEN — no flock support (non-POSIX) or an unopenable lockfile means
# "no lock", so the engine still runs and a front-end spawns as it did before the lock.

_NO_LOCK = -1     # sentinel: acquired "successfully" but without a real lock (fail-open)


def engine_lock_path() -> Path:
    return db_path().parent / "engine.lock"


def acquire_engine_lock() -> int | None:
    """Take the exclusive engine lock for this process. Returns an fd to HOLD for the
    process's life (never close it), `_NO_LOCK` if locking is unavailable (non-POSIX, or
    the lockfile can't be opened) so the engine still runs unguarded, or None if another
    engine genuinely owns it (the caller should exit).

    Retries briefly: `engine_is_running()` probes by taking the lock and releasing it, so
    a starting engine can momentarily collide with a probe — a few retries clear that
    transient hold without a spurious exit; a real owner stays held and we give up."""
    if fcntl is None:
        return _NO_LOCK
    try:
        fd = os.open(engine_lock_path(), os.O_CREAT | os.O_RDWR, 0o600)
    except OSError:
        return _NO_LOCK                   # can't open the lockfile → run unguarded, don't crash
    for attempt in range(5):
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except OSError:
            if attempt < 4:
                time.sleep(0.02)          # maybe a probe's transient hold — retry, don't exit
    os.close(fd)
    return None                           # held for real → another engine owns it


def engine_is_running() -> bool:
    """True if some process holds the engine lock — so a front-end should attach, not
    spawn. Probes by trying to take it non-blocking, then releasing at once. No flock
    support or an unopenable lockfile reads as not-running (spawn as before)."""
    if fcntl is None:
        return False
    try:
        fd = os.open(engine_lock_path(), os.O_CREAT | os.O_RDWR, 0o600)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False                      # got it → free → no engine holds it
    except OSError:
        return True                       # can't → held → an engine is running
    finally:
        os.close(fd)


_BUSY_TIMEOUT_MS = 5000   # wait this long for a WAL write lock before raising 'locked'


@asynccontextmanager
async def get_db():
    """One connection, row access by name. A busy timeout lets a write wait for the
    other process (the CLI shares this WAL file) instead of failing at once with
    'database is locked'."""
    p = SNAPSHOT.get() or db_path()
    if not p.exists():                    # create it owner-only; SQLite's -wal/-shm copy this mode
        os.close(os.open(p, os.O_CREAT | os.O_RDWR, 0o600))
    conn = await aiosqlite.connect(p)
    conn.row_factory = aiosqlite.Row
    await conn.execute(f"PRAGMA busy_timeout = {_BUSY_TIMEOUT_MS}")
    await conn.execute("PRAGMA secure_delete = ON")      # a removed row's bytes are zeroed: a forget forgets
    try:
        yield conn
    finally:
        await conn.close()


async def init_db() -> None:
    """Create the schema. Idempotent."""
    async with get_db() as conn:
        await conn.executescript(SCHEMA)
        # tasks.scheduled_for was both 'deadline' and 'when I work on it'; it meant the deadline.
        # Rename it once; the work time is the new slot (never guessed from old data).
        cur = await conn.execute("PRAGMA table_info(tasks)")
        if "scheduled_for" in [r[1] for r in await cur.fetchall()]:
            try:
                await conn.execute("ALTER TABLE tasks RENAME COLUMN scheduled_for TO deadline")
            except sqlite3.OperationalError as exc:
                if "no such column" not in str(exc):
                    raise                  # else another process (engine + MCP booting together) won the race
        await _add_column(conn, "tasks", "slot_start", "INTEGER")
        await _add_column(conn, "tasks", "slot_minutes", "INTEGER")
        await _add_column(conn, "tasks", "slot_by", "TEXT")
        # add-column migrations for DBs created before a column existed (CREATE TABLE
        # IF NOT EXISTS never alters an existing table).
        # evidence on the other two nouns, and the two pending columns Steps 2-3
        # consume. All nullable — an existing row migrates to NULL cleanly; the
        # write paths supply the value going forward. No backfill needed.
        await _add_column(conn, "tasks", "evidence", "TEXT")
        # completion time: a task done before this column existed has no known time —
        # leave it NULL (never fake one), so "done this week" counts only real completions.
        await _add_column(conn, "tasks", "completed_at", "INTEGER")
        await _add_column(conn, "tasks", "project", "TEXT")     # the project a task belongs to: a fact, not a name match
        await _add_column(conn, "tasks", "drop_reason", "TEXT")  # why a task was discarded (status 'dropped')
        await _add_column(conn, "tasks", "owner", "TEXT")        # NULL = the user
        await _add_column(conn, "tasks", "changed_at", "INTEGER")  # NULL on old rows = never stale
        await _add_column(conn, "events", "evidence", "TEXT")
        await _add_column(conn, "pending", "origin", "TEXT")
        await _add_column(conn, "pending", "existing_snapshot", "TEXT")
        await _add_column(conn, "pending", "at", "INTEGER")   # a task ask carries its scheduled time
        await _add_column(conn, "pending", "ask_type", "TEXT") # 'task' | 'belief' — how resolve applies it
        await _add_column(conn, "pending", "meta", "TEXT")     # an act proposal's arguments (json)
        await _add_column(conn, "pending", "action_id", "TEXT")  # the inbound action this card replies to (moves)
        # who RAISED the card: the channel of the first call (mcp:agent:<name>, mcp:user…), set once,
        # carried to a re-asked card, never moved by a second caller. The privacy key of events(answers).
        await _add_column(conn, "pending", "raised_by", "TEXT")
        # a question for the agent that raised the card first (ask-back): the owner sees it after this time
        await _add_column(conn, "pending", "held_until", "INTEGER")
        await _add_column(conn, "inbox", "meta", "TEXT")          # json: task_id / provenance / source
        await _add_column(conn, "inbox", "principal", "TEXT")     # who sent it (principals.py); NULL on old rows
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_inbox_id ON inbox(id)")            # raise-time channel lookup
        await conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_kind_at ON audit(kind, at)")  # card answers in a window
        # cards open across the upgrade: their raiser from the action that raised them (best effort,
        # once; a card re-tagged by a repeat before the upgrade keeps that later caller)
        await conn.execute("UPDATE pending SET raised_by=(SELECT channel FROM inbox WHERE inbox.id=pending.action_id "
                           "ORDER BY seq LIMIT 1) WHERE raised_by IS NULL AND action_id IS NOT NULL")
        await _add_column(conn, "events", "until", "INTEGER")     # when it stops mattering: hides, never deletes
        await _add_column(conn, "structured", "url", "TEXT")      # an asset's link (a sheet, a repo, a doc)
        await _add_column(conn, "audit", "principal", "TEXT")     # who a write belongs to (WHO); NULL on old rows
        await _add_column(conn, "audit", "card", "TEXT")          # the card it went through (CARD)
        await _add_column(conn, "tokens", "last_used_at", "INTEGER")  # when the token last authenticated
        await _add_column(conn, "principals", "platform", "TEXT")     # where a caller runs, set when it is made
        await _add_column(conn, "principals", "paused_at", "INTEGER")  # when the owner paused it; NULL = live
        await _add_column(conn, "principals", "proposed_by", "TEXT")  # an agent from a card: who proposed it
        await _add_column(conn, "principals", "card", "TEXT")         # the card the owner said yes to
        await _add_column(conn, "principals", "claimed_at", "INTEGER")  # when its proposer took its token
        await _add_column(conn, "changes", "valid_from", "INTEGER")   # NULL on older rows: their `at`
        await _add_column(conn, "chat_turns", "unsearched", "INTEGER")  # NULL = in the search index
        # the connector layer is gone (agents fetch through their own tools), and so are the
        # chat-client tables nothing read and the Today panel's `views`; drop them on a DB that
        # still has them. Idempotent.
        for t in ("raw_events", "metrics", "notes", "conversations", "channel_cursors", "agent_log", "views"):
            await conn.execute(f"DROP TABLE IF EXISTS {t}")
        await conn.commit()
        await _once(conn, "changes_backfilled", _backfill_changes)
        await _once(conn, "author_retagged", _retag)        # after the backfill: its rows come from the old logs
        await _once(conn, "changes_unnamed", _unname_forgotten)
        from .memory import store  # store imports this module
        if await _once(conn, "bus_unsaid", store.forgotten_before):
            await checkpoint()                              # the blanked words leave -wal too
        if fts5():
            await _once(conn, "search_filled", _fill_search)
        else:
            await _drop_search(conn)
        # an as_of copy (store.as_of) left by a process that died during the read; a fresh one may be in use
        for p in db_path().parent.glob("*.as-of.db*"):
            if p.stat().st_mtime < time.time() - 3600:
                p.unlink(missing_ok=True)


_TASK_EDITS = ("task_added", "completed", "discarded", "rescheduled", "assigned", "linked", "unlinked",
               "event_logged", "consent_approve_forget", "forget_fast_track")


async def _once(conn, key: str, step):
    """Run `step(conn)` once per database (kv `key`, set to what it returns), in an immediate transaction, so
    two processes that start together run it once. Returns what it returned, or None when it ran before."""
    await conn.execute("BEGIN IMMEDIATE")
    try:
        n = None
        if not await (await conn.execute("SELECT 1 FROM kv WHERE key=?", (key,))).fetchone():
            n = await step(conn)
            await conn.execute("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)", (key, str(n), now_ms()))
        await conn.commit()
        return n
    except BaseException:
        await conn.rollback()
        raise


async def _backfill_changes(conn) -> int:
    """The change rows that the old logs allow, oldest first. A record's changelog gives each save (content,
    provenance, who, card, note). The audit trail gives the commitment edits, the events, the dependencies
    and the forgets. The links, and the fields Ken kept no history of, come from their rows as they are now.
    Who is NULL where Ken did not keep it (before #55)."""
    rows = await _old_changes(conn)
    rows.sort(key=lambda r: r[-1])                         # by when; a record's own rows keep their order
    await conn.executemany("INSERT INTO changes (tbl, record, op, diff, principal, card, provenance, note, at) "
                           "VALUES (?,?,?,?,?,?,?,?,?)", rows)
    return len(rows)


async def _retag(conn) -> int:
    """The author tag of Ken's own writes (KEN), in the rows from before it had this value: only where the
    engine wrote the tag itself, as a whole value or at a fixed place in a line of its own. Never the text of a
    record, a card, a message or an Ask turn. Returns how many rows changed."""
    was, now = _KEN_WAS, KEN
    said = f"proposed by {was}"                             # a record's save note, alone or after "; "
    last = f"; {said}"
    n = 0
    for sql, more in (                                      # ?1 = the tag before, ?2 = the tag now
        ("UPDATE pending SET author=?2 WHERE author=?1", ()),
        # an act card's arguments, as json.dumps wrote them: the open card of a task is found by this text
        ("UPDATE pending SET meta=replace(meta, ?3, ?4) WHERE ask_type='act' AND instr(meta, ?3)",
         (f'"via": "{was}"', f'"via": "{now}"')),
        ("UPDATE outbox SET author=?2 WHERE author=?1", ()),
        # an audit line: "by <tag>" or "by <tag>: <detail>"
        ("UPDATE audit SET reason='by ' || ?2 || substr(reason, length(?3) + 1) WHERE reason=?3 OR substr(reason, 1, length(?3) + 2)=?3 || ': '",
         (f"by {was}",)),
        # a commitment edit that a card applied: "<tag>: <line>"
        ("UPDATE audit SET reason=?2 || substr(reason, length(?1) + 1) WHERE kind IN ('act_done', 'act_failed') AND substr(reason, 1, length(?1) + 2)=?1 || ': '",
         ()),
        # a Yes to an action card: "by you; proposed by <tag>"
        ("UPDATE audit SET reason=substr(reason, 1, length(reason) - length(?1)) || ?2 WHERE kind='act_approved' AND substr(reason, -length(?3))=?3",
         (last,)),
        # a card's answer: json, with the card's author
        ("UPDATE audit SET reason=replace(reason, ?3, ?4) WHERE kind='card_outcome' AND json_valid(reason) AND json_extract(reason, '$.author')=?1",
         (f'"author": "{was}"', f'"author": "{now}"')),
        ("UPDATE changes SET note=substr(note, 1, length(note) - length(?1)) || ?2 WHERE tbl='structured' AND (note=?3 OR substr(note, -length(?4))=?4)",
         (said, last)),
        # from the time of agents inside the engine: an agent's error rows and its run counters
        ("UPDATE audit SET ref=?2 WHERE ref=?1 AND kind IN ('agent_error', 'bad_cron')", ()),
        ("UPDATE OR REPLACE stats SET name=substr(name, 1, length(name) - length(?1)) || ?2 WHERE name IN ('run:' || ?1, 'spoke:' || ?1)",
         ()),
    ):
        n += (await conn.execute(sql, (was, now, *more))).rowcount
    # the old changelog of a record (no longer written): the note of each save, never its `prev` text
    for r in await (await conn.execute("SELECT id, changelog FROM structured WHERE instr(changelog, ?)", (said,))).fetchall():
        try:
            log = json.loads(r["changelog"])
        except ValueError:
            continue
        if not isinstance(log, list):
            continue
        new = [{**e, "note": e["note"][:-len(was)] + now}
               if isinstance(e, dict) and isinstance(e.get("note"), str) and (e["note"] == said or e["note"].endswith(last))
               else e for e in log]
        if new != log:
            await conn.execute("UPDATE structured SET changelog=? WHERE id=?", (json.dumps(new), r["id"]))
            n += 1
    return n


async def _fill_search(conn) -> int:
    """The search index, its triggers, and every row of its tables, from scratch: in one transaction (_once), so
    a start that dies midway leaves nothing, and the next start fills it again. Returns how many rows."""
    await conn.execute("DROP TABLE IF EXISTS search")     # an index left from before the fallback (_drop_search)
    await conn.execute("DROP TABLE IF EXISTS search_rows")
    for sql in _search_schema():
        await conn.execute(sql)
    for t, (_, name, body) in SEARCHED.items():
        hidden = " WHERE unsearched IS NULL" if t == "chat_turns" else ""
        await conn.execute(f"INSERT INTO search_rows (src, rid) SELECT '{t}', id FROM {t}{hidden}")
        await conn.execute(f"INSERT INTO search (rowid, name, body) SELECT r.n, {name.format(r=t)}, {body.format(r=t)} "
                           f"FROM search_rows r JOIN {t} ON {t}.id = r.rid WHERE r.src = '{t}'")
    return (await (await conn.execute("SELECT count(*) FROM search_rows")).fetchone())[0]


async def _drop_search(conn) -> None:
    """No FTS5 here: the triggers go (a write would fail on them), and so does the index, its words zeroed
    (secure_delete), so a forget in this time leaves no word in it. The next start with FTS5 fills it again.
    An SQLite with no FTS5 cannot drop `search` itself: it empties the index's own tables, and the fill drops it."""
    for (name,) in await (await conn.execute("SELECT name FROM sqlite_master WHERE type='trigger' "
                                             "AND name LIKE 'search!_%' ESCAPE '!'")).fetchall():
        await conn.execute(f"DROP TRIGGER IF EXISTS {name}")
    try:
        await conn.execute("DROP TABLE IF EXISTS search")
    except sqlite3.OperationalError:                        # no such module: fts5
        for (t,) in await (await conn.execute("SELECT name FROM sqlite_master WHERE name IN "
                                              "('search_data', 'search_idx', 'search_docsize', 'search_content')")).fetchall():
            # search_data rows 1 and 10 hold counts and segment ids, no word: without them, SQLite before
            # 3.5x cannot open the table to drop it
            await conn.execute(f"DELETE FROM {t}" + (" WHERE id NOT IN (1, 10)" if t == "search_data" else ""))
    await conn.execute("DROP TABLE IF EXISTS search_rows")
    await conn.execute("DELETE FROM kv WHERE key='search_filled'")
    await conn.commit()


async def checkpoint(tries: int = 3) -> None:
    """Copy the WAL into the file and empty it, so a forget's words do not wait in `-wal`. A reader that holds
    an older snapshot keeps it from finishing: it tries again a few times, then logs an error, and the next
    forget's checkpoint empties `-wal`. A failure never fails the forget."""
    try:
        async with get_db() as c:
            await c.execute("PRAGMA busy_timeout = 1000")
            for i in range(tries):
                if not (await (await c.execute("PRAGMA wal_checkpoint(TRUNCATE)")).fetchone())[0]:   # 0: done
                    return
                await asyncio.sleep(0.2 * (i + 1))
        _log.error("checkpoint after a forget: a reader kept -wal busy; the next forget empties it")
    except sqlite3.Error as exc:
        _log.error("checkpoint after a forget: %s", exc)


async def _unname_forgotten(conn) -> int:
    """unname() each record forgotten before a forget did it itself."""
    kinds = await (await conn.execute("SELECT DISTINCT record FROM changes WHERE tbl='structured' AND op='deleted'")).fetchall()
    for (kind,) in kinds:
        await unname(conn, kind)
    return len(kinds)


async def unname(c, kind: str) -> None:
    """A forgotten record leaves the changes table, up to its last forget: its own rows and its links' rows
    lose their values (diff, evidence), and a commitment's row that holds its key holds in its place what the
    forget left there: no project, and as owner the name as given that the forget wrote (store._unown), else
    none. Who, when and what stay. The one exception to append-only: a forget must forget."""
    forget = await (await c.execute("SELECT seq, at, principal FROM changes WHERE tbl='structured' AND record=? "
                                    "AND op='deleted' ORDER BY seq DESC LIMIT 1", (kind,))).fetchone()
    if forget is None:
        return
    await c.execute("UPDATE changes SET diff='{}', evidence=NULL WHERE seq <= ?2 AND ((tbl='structured' AND record=?1) OR "
                    "(tbl='links' AND (json_extract(record, '$[0]')=?1 OR json_extract(record, '$[2]')=?1)))",
                    (kind, forget["seq"]))
    rows = [(r["seq"], r["record"], json.loads(r["diff"]), r) for r in await (await c.execute(
        "SELECT seq, record, diff, at, principal FROM changes WHERE tbl='tasks' AND seq <= ? AND instr(diff, ?) ORDER BY seq",
        (forget["seq"], json.dumps(kind)))).fetchall()]
    # the name each commitment got from the forget itself: its rows, by the same caller, within a second of it.
    # ponytail: a time window; a forget id on each row if a forget ever takes longer
    gave = {rec: d["owner"][1] for _, rec, d, r in rows if d.get("owner", [None])[0] == kind
            and r["principal"] == forget["principal"] and r["at"] >= forget["at"] - 1000}
    for seq, rec, d, _ in rows:
        d = {f: [(gave.get(rec) if f == "owner" else None) if v == kind else v for v in pair] for f, pair in d.items()}
        await c.execute("UPDATE changes SET diff=? WHERE seq=?",
                        (json.dumps({f: pair for f, pair in d.items() if pair[0] != pair[1]}), seq))


async def _old_changes(conn) -> list[tuple]:
    rows: list[tuple] = []

    def add(tbl, record, op, diff, at, a=None, provenance=None, note=None) -> None:
        """One row; `a` is the audit row it comes from (its principal and card)."""
        rows.append((tbl, record, op, json.dumps(diff), a["principal"] if a else None, a["card"] if a else None,
                     provenance, note, at))

    def made(r, tbl: str, skip=()) -> dict:
        return {f: [None, r[f]] for f in FIELDS[tbl] if r[f] is not None and f not in skip}

    for s in await (await conn.execute("SELECT * FROM structured")).fetchall():
        try:
            log = [e for e in json.loads(s["changelog"] or "[]") if isinstance(e, dict)]
        except ValueError:
            log = []
        if not log:
            add("structured", s["id"], "created", made(s, "structured"), s["updated_at"], provenance=s["provenance"])
        for i, e in enumerate(log):                         # the content after a save: the next save's `prev`
            after = log[i + 1].get("prev", s["content"]) if i + 1 < len(log) else s["content"]
            by = {"principal": e.get("who"), "card": e.get("card")}
            if "prev" not in e:                             # the first save: the fields Ken has, as they are now
                diff = {**made(s, "structured", ("content", "provenance")), "content": [None, after],
                        "provenance": [None, e.get("by")]}
            else:
                was_by = log[i - 1].get("by") if i else None
                diff = {**({"content": [e["prev"], after]} if e["prev"] != after else {}),
                        **({"provenance": [was_by, e.get("by")]} if was_by != e.get("by") else {})}
            add("structured", s["id"], "created" if "prev" not in e else "updated", diff, e.get("at") or s["updated_at"],
                by, e.get("by"), e.get("note"))

    audit: dict[str, list] = {}
    marks = ",".join("?" * len(_TASK_EDITS))
    for a in await (await conn.execute(f"SELECT kind, ref, reason, at, principal, card FROM audit WHERE kind IN ({marks}) "
                                       "ORDER BY at, rowid", _TASK_EDITS)).fetchall():
        audit.setdefault(a["ref"] or "", []).append(a)
    for t in await (await conn.execute("SELECT * FROM tasks")).fetchall():
        log = audit.get(t["id"], [])
        kinds = {a["kind"] for a in log}
        # the commitment as it was made: open, with no deadline or owner when an edit set them later
        state = {f: t[f] for f in FIELDS["tasks"]} | {"status": "open", "drop_reason": None}
        state |= {"deadline": None} if "rescheduled" in kinds else {}
        state |= {"owner": None} if "assigned" in kinds else {}
        first = next((a for a in log if a["kind"] == "task_added"), None)
        add("tasks", t["id"], "created", {f: [None, v] for f, v in state.items() if v is not None},
            first["at"] if first else t["created_at"], first, t["provenance"])
        for a in log:
            reason = (a["reason"] or "").split(": ", 1)[-1]          # "by ken: <detail>"
            if a["kind"] in ("completed", "discarded"):
                now = "done" if a["kind"] == "completed" else "dropped"
                diff = {"status": [state["status"], now],
                        **({"drop_reason": [None, t["drop_reason"]]} if now == "dropped" and t["drop_reason"] else {})}
                state["status"] = now
            elif a["kind"] == "rescheduled" and (m := re.search(r"(\d{12,})$", reason)):
                diff, state["deadline"] = {"deadline": [state["deadline"], int(m.group(1))]}, int(m.group(1))
            elif a["kind"] == "assigned":
                owner = None if reason == "the user" else reason
                diff, state["owner"] = {"owner": [state["owner"], owner]}, owner
            elif a["kind"] in ("linked", "unlinked") and "depends on " in reason:
                key = json.dumps([t["id"], reason.rsplit("depends on ", 1)[1]])
                add("task_deps", key, "created" if a["kind"] == "linked" else "deleted", {}, a["at"], a)
                continue
            else:
                continue
            add("tasks", t["id"], "updated", diff, a["at"], a)
        if t["status"] != state["status"]:                  # closed before Ken audited it: when it closed, by whom unknown
            add("tasks", t["id"], "updated", {"status": [state["status"], t["status"]],
                                              **({"drop_reason": [None, t["drop_reason"]]} if t["drop_reason"] else {})},
                t["completed_at"] or t["created_at"])
    audited = {r[1] for r in rows if r[0] == "task_deps"}
    for d in await (await conn.execute("SELECT * FROM task_deps")).fetchall():
        if (key := json.dumps([d["task"], d["depends_on"]])) not in audited:
            add("task_deps", key, "created", {}, d["at"])
    for e in await (await conn.execute("SELECT * FROM events")).fetchall():
        a = next(iter(audit.get(e["id"], [])), None)
        # no audit row: the event's own time, but never later than now (an event ahead is not made yet)
        add("events", e["id"], "created", made(e, "events"), a["at"] if a else min(e["at"], now_ms()), a, e["provenance"])
    for lk in await (await conn.execute("SELECT * FROM links")).fetchall():
        add("links", json.dumps([lk["src"], lk["rel"], lk["dst"]]), "created", made(lk, "links"), lk["at"])
    for ref, log in audit.items():
        for a in log:
            if a["kind"] in ("consent_approve_forget", "forget_fast_track"):
                add("structured", ref, "deleted", {}, a["at"], a)
    return rows


async def _add_column(conn, table: str, column: str, decl: str) -> None:
    """Add a column if the table lacks it."""
    cur = await conn.execute(f"PRAGMA table_info({table})")
    if column in [r[1] for r in await cur.fetchall()]:
        return
    try:
        await conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")
    except sqlite3.OperationalError as exc:
        if "duplicate column" not in str(exc):
            raise         # else another process (engine + MCP server booting together) won the race


async def audit(kind: str, ref: str | None, reason: str) -> None:
    """Record a drop or a notable engine event. One writer for every module, so
    the audit shape lives in exactly one place (a drop is never a silent continue)."""
    async with get_db() as c:
        await c.execute(
            "INSERT INTO audit (id, kind, ref, reason, at, principal, card) VALUES (?,?,?,?,?,?,?)",
            (new_id(), kind, ref, reason, now_ms(), WHO.get(), CARD.get() or None))
        await c.commit()
