"""Memory — DAOs for the nouns (tasks, events) and the structured layer. The
consent gate is the only path that changes a *belief* (its content). Confidence is
a derived freshness signal, not a gated belief edit. (AGENTS.md)
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import tempfile
import unicodedata
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

from .. import db as _db
from ..contracts import (
    NOUN,
    Event,
    Evidence,
    Provenance,
    StructuredEntry,
    Task,
    orient,
)
from ..util import FIND_SKIP, find_words, new_id, norm, now_ms, slug, split_deadline, title_of

# ── evidence serde (one shape, shared by the store and the consent gate) ────

def evidence_dicts(items, n: int | None = None) -> list[dict]:
    """`[{ref, source}]` — the one wire shape for evidence. With `n`, the origin (first) plus
    the newest ones, since writes append and the newest ref is the one a card rests on."""
    rows = [{"ref": e.ref, "source": e.source} for e in items]
    if n is not None and len(rows) > n:
        rows = rows[:1] + rows[-(n - 1):] if n > 1 else rows[-1:]
    return rows


def evidence_dump(evidence: list[Evidence]) -> str:
    return json.dumps(evidence_dicts(evidence))


def evidence_load(raw: str | None) -> list[Evidence]:
    # tolerant: an extra key in a stored row must not take every read surface down
    return [Evidence(ref=str(e.get("ref", "")), source=str(e.get("source", "")))
            for e in json.loads(raw or "[]") if isinstance(e, dict)]


async def bump(name: str, at: int, by: int = 1) -> None:
    """Increment an observability counter and stamp its last time. Cheap enough to
    call on every tick; the CLI reads these for the System dashboard."""
    async with _db.get_db() as c:
        await c.execute(
            "INSERT INTO stats (name, count, last_at) VALUES (?,?,?) "
            "ON CONFLICT(name) DO UPDATE SET count=count+excluded.count, last_at=excluded.last_at",
            (name, by, at))
        await c.commit()


async def log_action(agent: str, action: str, target: str | None = None,
                     detail: str | None = None) -> None:
    """Record what a write path DID (completed, rescheduled, collapsed) in the audit trail,
    which `ken activity` reads."""
    await _db.audit(action, target, f"by {agent}" + (f": {detail}" if detail else ""))


# ── the changes table: one row per committed write, in the write's own transaction ──

async def _row(c, tbl: str, record: str) -> dict | None:
    """One row of tasks, events or structured by its id, as stored, or None."""
    r = await (await c.execute(f"SELECT * FROM {tbl} WHERE id=?", (record,))).fetchone()
    return dict(r) if r else None


async def _changed(c, tbl: str, record: str, before: dict | None, after: dict | None, *, note: str | None = None) -> None:
    """Append the change row for one ledger row that this transaction wrote: {field: [was, now]} for each field
    of db.FIELDS that differs, who (WHO), the card (CARD), the write's provenance and evidence (WHY), and when
    it happened (AT, as valid_from). An update that changed no field (only a time Ken keeps for itself) writes
    no row."""
    b, a = before or {}, after or {}
    diff = {f: [b.get(f), a.get(f)] for f in _db.FIELDS[tbl] if b.get(f) != a.get(f)}
    if before is not None and after is not None and not diff:
        return
    provenance, evidence = _db.WHY.get()
    at = now_ms()
    await c.execute("INSERT INTO changes (tbl, record, op, diff, principal, card, provenance, evidence, note, at, "
                    "valid_from) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    (tbl, record, "created" if before is None else "deleted" if after is None else "updated",
                     json.dumps(diff), _db.WHO.get(), _db.CARD.get() or None, provenance, evidence, note, at,
                     _db.AT.get() or at))


def _when() -> int:
    """When the write being made happened: a dated write's `at` (db.at), else now."""
    return _db.AT.get() or now_ms()


async def _begin(c) -> None:
    """Take the write lock before a change row's `before` read. Python's sqlite opens a transaction only at
    the first write, so without this a second writer can change the row between the read and the write,
    and the change row then claims its field or keeps a wrong `was`."""
    if not c.in_transaction:
        await c.execute("BEGIN IMMEDIATE")


async def _update(c, tbl: str, record: str, sql: str, args) -> int:
    """Run one UPDATE of the row `record` and append its change row. Returns the rows it changed."""
    await _begin(c)
    before = await _row(c, tbl, record)
    n = (await c.execute(sql, args)).rowcount
    if n:
        await _changed(c, tbl, record, before, await _row(c, tbl, record))
    return n


def _key(*parts: str) -> str:
    """The record key of a link ([src, rel, dst]) or a dependency ([task, depends_on])."""
    return json.dumps(list(parts))


async def get_meta(key: str) -> str | None:
    """Small durable agent state (kv), e.g. an agent's last check-in day."""
    async with _db.get_db() as c:
        cur = await c.execute("SELECT value FROM kv WHERE key=?", (key,))
        row = await cur.fetchone()
    return row["value"] if row else None


async def set_meta(key: str, value: str) -> None:
    async with _db.get_db() as c:
        await c.execute(
            "INSERT INTO kv (key, value, updated_at) VALUES (?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            (key, value, now_ms()))
        await c.commit()


# ── tasks ──────────────────────────────────────────────────────────────────

async def add_task(text: str, provenance: Provenance,
                   deadline: int | None = None,
                   evidence: list[Evidence] | None = None, *, project: str | None = None,
                   owner: str | None = None, conn=None) -> tuple[str, bool]:
    """Create an open task, or no-op if an identical open task already exists (matched
    on the normalized text) — an agent re-proposing a task it already has must not
    duplicate it. Returns (id, created): created is False when it already existed.

    Pass `conn` to run inside an existing transaction — the consent gate uses this to add
    the task and clear its pending ask together, so a mid-write failure cannot leave a task
    the user then rejects. When `conn` is given, the caller commits.

    `evidence` is persisted as-is (Step 1 plumbing: no requirement or validation yet).
    An existing task is never re-evidenced — only a newly created row stores it.
    `project` (a projects.<slug> kind) follows the schedule's rule: an existing task adopts
    one only when it has none; it is never silently moved to a different project."""
    key = norm(text)

    async def _do(c) -> tuple[str, bool]:
        await _begin(c)
        cur = await c.execute("SELECT * FROM tasks WHERE status='open'")
        for row in await cur.fetchall():
            if norm(row["text"]) != key:
                continue
            # adopt a schedule for a previously-unscheduled task; never silently
            # RE-schedule one that already has a time.
            if deadline is not None and row["deadline"] is None:
                await c.execute("UPDATE tasks SET deadline=? WHERE id=?",
                                (deadline, row["id"]))
            if project and row["project"] is None:
                await c.execute("UPDATE tasks SET project=? WHERE id=?", (project, row["id"]))
            if owner and row["owner"] is None:            # an owner, like a project: adopted, never moved
                await c.execute("UPDATE tasks SET owner=?, changed_at=? WHERE id=?", (owner, _when(), row["id"]))
            elif _db.AT.get():                            # a dated add: the commitment was stated then
                await c.execute("UPDATE tasks SET changed_at=? WHERE id=?", (_db.AT.get(), row["id"]))
            await _changed(c, "tasks", row["id"], dict(row), await _row(c, "tasks", row["id"]))
            if conn is None:
                await c.commit()
            return row["id"], False
        tid = new_id()
        await c.execute(
            # changed_at stays NULL: a creation competes with no later edit. A dated add: when it was stated.
            "INSERT INTO tasks (id, text, status, deadline, provenance, evidence, created_at, project, owner, changed_at) "
            "VALUES (?,?,'open',?,?,?,?,?,?,?)",
            (tid, text, deadline, provenance.value,
             evidence_dump(evidence or []), now_ms(), project or None, owner or None, _db.AT.get()),
        )
        await _changed(c, "tasks", tid, None, await _row(c, "tasks", tid))
        if conn is None:
            await c.commit()
        return tid, True

    if conn is not None:
        return await _do(conn)
    async with _db.get_db() as c:
        return await _do(c)


async def adopt_onto_task(task_id: str, *, deadline: int | None = None,
                          evidence: list[Evidence] | None = None, project: str | None = None) -> bool:
    """Reconcile a fuzzy-duplicate proposal onto an existing open task — the collapse
    primitive. Fuzzy dedup cannot fall through `add_task`'s exact-norm path, so the
    gate names the target task by id and adopts a new time and/or evidence onto it.

    A schedule is adopted ONLY when the task has none yet — the same guard `add_task`
    keeps: an already-scheduled task is never silently re-timed. Evidence is adopted
    only when the task carries none yet, so the first 'why' behind it survives. Returns
    True when a row actually changed."""
    async with _db.get_db() as c:
        cur = await c.execute(
            "SELECT deadline, evidence, project FROM tasks WHERE id=? AND status='open'", (task_id,))
        row = await cur.fetchone()
        if row is None:
            return False
        sets, args = [], []
        if deadline is not None and row["deadline"] is None:
            sets.append("deadline=?")
            args.append(deadline)
        if evidence and not evidence_load(row["evidence"]):
            sets.append("evidence=?")
            args.append(evidence_dump(evidence))
        if project and row["project"] is None:        # a project, like a time: adopted, never moved
            sets.append("project=?")
            args.append(project)
        if not sets:
            return False
        args.append(task_id)
        await _update(c, "tasks", task_id, f"UPDATE tasks SET {', '.join(sets)} WHERE id=?", args)
        await c.commit()
    return True


async def _close_task(task_id: str, status: str, reason: str | None = None) -> bool:
    """Close an open task as `done` or `dropped`. Validated: it only ever flips an existing open
    task, so a stale or forged token cannot invent or reopen one. Returns True if a row changed."""
    async with _db.get_db() as c:
        n = await _update(c, "tasks", task_id,
                          "UPDATE tasks SET status=?, completed_at=?, drop_reason=?, changed_at=? WHERE id=? AND status='open'",
                          (status, _when(), reason, _when(), task_id))
        await c.commit()
        return n > 0


async def complete_task(task_id: str) -> bool:
    """Mark an open task done."""
    return await _close_task(task_id, "done")


async def discard_task(task_id: str, reason: str = "") -> bool:
    """Close an open task as DROPPED, not done: it was not finished, it stopped mattering. Kept
    apart from complete_task so history and the done counts stay true."""
    return await _close_task(task_id, "dropped", " ".join(str(reason or "").split())[:500] or None)


async def reschedule(task_id: str, when_ms: int) -> bool:
    """Re-time an existing open task — the EXPLICIT reschedule primitive. Distinct
    from add_task/adopt, which never silently re-time a task that already has one; a
    reschedule is a deliberate user instruction, so it overwrites the time. A date phrase
    left in the text ("by March 20") is stripped: the field is the one date, so the text can never contradict it.
    Returns True if a row changed."""
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT text FROM tasks WHERE id=?", (task_id,))).fetchone()
        text = split_deadline(row["text"], datetime.now())[0] if row else ""   # noqa: DTZ005 — only the text is used
        n = await _update(c, "tasks", task_id, "UPDATE tasks SET deadline=?, text=?, changed_at=? WHERE id=? AND status='open'",
                          (when_ms, text, _when(), task_id))
        await c.commit()
        return n > 0


async def set_slot(task_id: str, start_ms: int | None, minutes: int | None, by: str | None = None) -> bool:
    """Set (or, with None, clear) when the user works on an open task, and who set it ('user' | 'agent').
    A planning act, not world knowledge: written at once. Overlaps are allowed. Returns True if a row changed."""
    async with _db.get_db() as c:
        n = await _update(c, "tasks", task_id, "UPDATE tasks SET slot_start=?, slot_minutes=?, slot_by=? WHERE id=? AND status='open'",
                          (start_ms, minutes, by if start_ms else None, task_id))
        await c.commit()
        return n > 0


def _task(r) -> Task:
    """One tasks row -> Task. The single loader, so a new column lands everywhere at once."""
    return Task(id=r["id"], text=r["text"], status=r["status"],
                deadline=r["deadline"], provenance=Provenance(r["provenance"]),
                evidence=evidence_load(r["evidence"]), created_at=r["created_at"],
                completed_at=r["completed_at"], project=r["project"], drop_reason=r["drop_reason"],
                slot_start=r["slot_start"], slot_minutes=r["slot_minutes"], slot_by=r["slot_by"],
                owner=r["owner"], changed_at=r["changed_at"])


async def set_task_project(task_id: str, project: str | None) -> bool:
    """Put an open task on a project (a projects.<slug> kind), or on none. The one path
    that MOVES a task between projects: a deliberate edit, never a side effect of a capture.
    A project Ken does not hold is refused: a task never points at a record that is not there."""
    async with _db.get_db() as c:
        if project and not await (await c.execute("SELECT 1 FROM structured WHERE id=?", (project,))).fetchone():
            return False
        n = await _update(c, "tasks", task_id, "UPDATE tasks SET project=? WHERE id=? AND status='open'",
                          (project or None, task_id))
        await c.commit()
        return n > 0


async def set_task_owner(task_id: str, owner: str | None) -> bool:
    """Hand an open task to someone (people.<slug> or a name as given), or back to the user
    (None). The one path that MOVES a task between owners. Returns True if a row changed."""
    async with _db.get_db() as c:
        n = await _update(c, "tasks", task_id, "UPDATE tasks SET owner=?, changed_at=? WHERE id=? AND status='open'",
                          (owner or None, _when(), task_id))
        await c.commit()
        return n > 0


async def depends_on_path(start: str, target: str) -> bool:
    """True when `target` is reachable from `start` along dependencies (start waits on … on
    target). The cycle check: linking A on B is refused when A is reachable from B."""
    async with _db.get_db() as c:
        edges: dict[str, list[str]] = {}
        for r in await (await c.execute("SELECT task, depends_on FROM task_deps")).fetchall():
            edges.setdefault(r["task"], []).append(r["depends_on"])
    seen, todo = set(), [start]
    while todo:
        n = todo.pop()
        if n == target:
            return True
        if n not in seen:
            seen.add(n)
            todo += edges.get(n, [])
    return False


async def link_task(task_id: str, depends_on: str) -> str:
    """Task `task_id` waits on `depends_on`. Returns 'linked', 'cycle' (itself, or the
    dependency already waits on it, directly or not) or 'task_absent' (either task missing or
    the waiting one closed)."""
    if task_id == depends_on or await depends_on_path(depends_on, task_id):
        return "cycle"
    async with _db.get_db() as c:
        ok = await (await c.execute("SELECT 1 FROM tasks WHERE id=? AND status='open'", (task_id,))).fetchone()
        dep = await (await c.execute("SELECT 1 FROM tasks WHERE id=?", (depends_on,))).fetchone()
        if not (ok and dep):
            return "task_absent"
        if (await c.execute("INSERT OR IGNORE INTO task_deps (task, depends_on, at) VALUES (?,?,?)",
                            (task_id, depends_on, now_ms()))).rowcount:
            await _changed(c, "task_deps", _key(task_id, depends_on), None, {})
        await c.commit()
    return "linked"


async def unlink_task(task_id: str, depends_on: str) -> bool:
    async with _db.get_db() as c:
        n = (await c.execute("DELETE FROM task_deps WHERE task=? AND depends_on=?", (task_id, depends_on))).rowcount
        if n:
            await _changed(c, "task_deps", _key(task_id, depends_on), {}, None)
        await c.commit()
        return n > 0


async def deps_map() -> dict[str, list[dict]]:
    """Every dependency, one read: {task id: [{id, text, status}]} of the tasks it waits on."""
    async with _db.get_db() as c:
        cur = await c.execute("SELECT d.task, t.id, t.text, t.status FROM task_deps d "
                              "JOIN tasks t ON t.id = d.depends_on ORDER BY d.at")
        out: dict[str, list[dict]] = {}
        for r in await cur.fetchall():
            out.setdefault(r["task"], []).append({"id": r["id"], "text": r["text"], "status": r["status"]})
    return out


async def tasks_by_status(statuses: tuple[str, ...], limit: int = 200) -> list[Task]:
    """Tasks in any of `statuses`, most recently closed (else created) first."""
    marks = ",".join("?" * len(statuses))
    async with _db.get_db() as c:
        cur = await c.execute(f"SELECT * FROM tasks WHERE status IN ({marks}) "
                              "ORDER BY COALESCE(completed_at, created_at) DESC LIMIT ?", (*statuses, limit))
        return [_task(r) for r in await cur.fetchall()]


async def done_since(since_ms: int) -> list[Task]:
    """Tasks marked done at or after `since_ms`, newest first — the week's completions.
    A task done before completion times existed has completed_at NULL and is not counted."""
    async with _db.get_db() as c:
        cur = await c.execute(
            "SELECT * FROM tasks WHERE status='done' AND completed_at>=? "
            "ORDER BY completed_at DESC LIMIT 50", (since_ms,))
        rows = await cur.fetchall()
    return [_task(r) for r in rows]


async def task_by_id(task_id: str) -> Task | None:
    """One task by id, any status, or None."""
    async with _db.get_db() as c:
        cur = await c.execute("SELECT * FROM tasks WHERE id=?", (task_id,))
        r = await cur.fetchone()
    return None if r is None else _task(r)


async def open_tasks() -> list[Task]:
    async with _db.get_db() as c:
        cur = await c.execute("SELECT * FROM tasks WHERE status='open' ORDER BY created_at")
        rows = await cur.fetchall()
    return [_task(r)
            for r in rows]


async def find_tasks(query: str, *, include_done: bool = True, limit: int = 20) -> list[Task]:
    """Text-search tasks, newest first. Unlike open_tasks, this reaches COMPLETED (and dropped)
    tasks when `include_done` — the on-demand lookup for "is that done?" that the bounded
    open-view preload cannot answer. A task matches when its text holds the query as a phrase,
    or holds every searchable word of it in any order (find_words: the same words and light stem
    as the MCP find; a word matches a word it starts, so 'voices' finds 'voice'). An empty query
    matches nothing. ponytail: every row is tokenized per call; an index when a history outgrows it."""
    q = norm(str(query))
    if not q:
        return []
    words = find_words(q)
    where = "" if include_done else " WHERE status='open'"
    async with _db.get_db() as c:
        cur = await c.execute(f"SELECT * FROM tasks{where} ORDER BY created_at DESC")
        rows = await cur.fetchall()

    def hit(text: str) -> bool:
        t = norm(text)
        if q in t:
            return True
        have = find_words(t)
        return bool(words) and all(any(h.startswith(w) or w.startswith(h) for h in have) for w in words)
    return [_task(r) for r in rows if hit(r["text"])][:limit]


async def add_event(summary: str, at: int, provenance: Provenance, evidence: list[Evidence],
                    until: int | None = None, *, conn=None) -> str:
    """Log an event: something that happened (or a dated happening ahead). Only the gate calls this. Pass
    `conn` to run inside the caller's transaction (it commits). Returns the event's id."""
    eid = new_id()

    async def _do(c) -> None:
        await c.execute("INSERT INTO events (id, summary, at, provenance, evidence, until) VALUES (?,?,?,?,?,?)",
                        (eid, summary, at, provenance.value, evidence_dump(evidence), until))
        with _db.at(min(at, now_ms())):                     # it is true from when it happened, not when it was logged
            await _changed(c, "events", eid, None, await _row(c, "events", eid))

    if conn is not None:
        await _do(conn)
        return eid
    async with _db.get_db() as c:
        await _do(c)
        await c.commit()
    return eid


def _event(r) -> Event:
    return Event(id=r["id"], summary=r["summary"], at=r["at"], provenance=Provenance(r["provenance"]),
                 evidence=evidence_load(r["evidence"]), until=r["until"])


async def events_citing(ref: str, *, limit: int = 50) -> list[Event]:
    """Events whose evidence cites `ref` (a task id: its reports), newest first, expired or
    not. Matches the exact dump shape `evidence_dump` writes, so a ref never matches a
    substring of another id by accident."""
    needle = f'%"ref": "{ref}"%'
    async with _db.get_db() as c:
        cur = await c.execute(
            "SELECT * FROM events WHERE evidence LIKE ? ORDER BY at DESC, rowid DESC LIMIT ?", (needle, limit))
        rows = await cur.fetchall()
    return [_event(r) for r in rows if _cites(r["evidence"], ref)]


async def last_reports(ids: list[str]) -> dict[str, Event]:
    """The newest event that cites each of `ids` (a task's last report, as events_citing orders them), in
    one read: {id: event}. An id with no report is not in it."""
    if not ids:
        return {}
    async with _db.get_db() as c:
        rows = await (await c.execute(
            "SELECT e.*, json_extract(j.value, '$.ref') AS cited FROM events e, json_each(e.evidence) j "
            "WHERE json_extract(j.value, '$.ref') IN (SELECT value FROM json_each(?)) "
            "ORDER BY e.at DESC, e.rowid DESC", (json.dumps(ids),))).fetchall()
    out: dict[str, Event] = {}
    for r in rows:
        out.setdefault(r["cited"], _event(r))
    return out


def _cites(raw: str | None, ref: str) -> bool:
    return any(e.ref == ref for e in evidence_load(raw))


_LIVE = "(until IS NULL OR until >= ?)"      # the ONE boundary every read and the gauge share


async def recent_events(limit: int = 10, *, now: int | None = None) -> list[Event]:
    """The most recent LIVE events, newest first — the bounded slice the judge dedups a
    proposed event against. Generic: it knows nothing about what any event means."""
    now = now or now_ms()
    async with _db.get_db() as c:
        cur = await c.execute(f"SELECT * FROM events WHERE {_LIVE} ORDER BY at DESC LIMIT ?", (now, limit))
        rows = await cur.fetchall()
    return [_event(r) for r in rows]


async def find_events(query: str, *, limit: int = 20, now: int | None = None) -> list[Event]:
    """Text-search LIVE events by a normalized substring of `query`, newest first — the
    on-demand "when did that happen?" lookup the bounded recent-events preload cannot
    answer. Generic substring match on norm(summary); an empty query matches nothing."""
    q = norm(str(query))
    if not q:
        return []
    now = now or now_ms()
    async with _db.get_db() as c:
        cur = await c.execute(f"SELECT * FROM events WHERE {_LIVE} ORDER BY at DESC", (now,))
        rows = await cur.fetchall()
    return [_event(r) for r in rows if q in norm(r["summary"])][:limit]


async def events_between(lo: int, hi: int, *, now: int | None = None, limit: int = 200) -> list[Event]:
    """LIVE events whose time falls in [lo, hi], newest first."""
    now = now or now_ms()
    async with _db.get_db() as c:
        cur = await c.execute(f"SELECT * FROM events WHERE {_LIVE} AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT ?",
                              (now, lo, hi, limit))
        return [_event(r) for r in await cur.fetchall()]


async def card_answers(lo: int, hi: int, *, channel: str | None = None, limit: int | None = 200,
                       card: str | None = None, before: tuple[int, int] | None = None) -> tuple[list[dict], bool]:
    """The user's answers to cards in [lo, hi], newest first, from the gate's card_outcome rows:
    {card_id, kind, ask_type, outcome (approved | rejected | not_same), channel, at, kept?, dropped?,
    held?, decided_by? (the principal that answered)}. With `channel`, only the cards that channel raised (an agent token sees its own cards,
    never another's), filtered in SQL (a pre-JSON row is skipped, never an error). One answer per
    card: the newest row IN THE WINDOW wins (a failed apply retried by a second tap leaves two rows).
    Returns (answers, more): `more` when the limit cut the OLDEST answers (page with an earlier until).
    `limit=None`: every answer in the window (changes() counts them all). `card`: that card's answer only.
    Each answer has `seq` (its row); `before` = (at, seq) of the last answer of a page: the next page starts
    after it, so it moves on even when more than `limit` answers share one millisecond."""
    sql = ("SELECT rowid, ref, reason, at FROM audit WHERE kind='card_outcome' AND at BETWEEN ? AND ?"
           + (" AND json_valid(reason) AND json_extract(reason, '$.channel') = ?" if channel is not None else "")
           + (" AND ref = ?" if card is not None else "")
           + (" AND (at < ? OR (at = ? AND rowid < ?))" if before is not None else "") + " ORDER BY at DESC, rowid DESC")
    args = ((lo, hi) + ((channel,) if channel is not None else ()) + ((card,) if card is not None else ())
            + ((before[0], before[0], before[1]) if before is not None else ()))
    out, seen, more = [], set(), False
    async with _db.get_db() as c:
        cur = await c.execute(sql, args)
        async for r in cur:
            if r["ref"] in seen:
                continue
            if limit is not None and len(out) >= limit:
                more = True
                break
            try:
                d = json.loads(r["reason"] or "{}")
            except ValueError:
                continue
            seen.add(r["ref"])
            out.append({"card_id": r["ref"], "kind": d.get("kind", ""), "ask_type": d.get("ask_type", ""),
                        "outcome": d.get("outcome", ""), "channel": d.get("channel", ""), "at": r["at"], "seq": r["rowid"],
                        **{k: d[k] for k in ("kept", "dropped", "held", "decided_by", "origin", "author", "title") if k in d}})
    return out, more


async def expired_events(now: int | None = None) -> int:
    """How many events have stopped mattering (a gauge for the maintainer's audit row)."""
    now = now or now_ms()
    async with _db.get_db() as c:
        cur = await c.execute(f"SELECT count(*) FROM events WHERE NOT {_LIVE}", (now,))
        return (await cur.fetchone())[0]


async def latest_report(task_id: str) -> Event | None:
    """The report on a task that was LOGGED last (insert order, not `at`: a report told
    today about last week is still the newest word on the task). Expired or not."""
    needle = f'%"ref": "{task_id}"%'
    async with _db.get_db() as c:
        cur = await c.execute("SELECT * FROM events WHERE evidence LIKE ? ORDER BY rowid DESC LIMIT 5", (needle,))
        rows = await cur.fetchall()
    return next((_event(r) for r in rows if _cites(r["evidence"], task_id)), None)


# ── the maintained structured layer (evidence-backed, versioned) ───────────

_UPSERT_STRUCTURED_SQL = (
    "INSERT INTO structured "
    "(id, kind, subject, content, evidence, confidence, provenance, updated_at, url) "
    "VALUES (?,?,?,?,?,?,?,?,?) "
    "ON CONFLICT(id) DO UPDATE SET content=excluded.content, subject=excluded.subject, "
    "evidence=excluded.evidence, confidence=excluded.confidence, "
    "provenance=excluded.provenance, updated_at=excluded.updated_at, "
    "url=COALESCE(excluded.url, structured.url)"
)


async def upsert_structured(entry: StructuredEntry, *, change_note: str, conn=None) -> None:
    """Insert a new belief, or revise one. Only the consent gate should call this. The change row (what
    changed, who, the card, `change_note`) lands in the same transaction, so no version is ever lost.

    Pass `conn` to run inside an existing transaction — the consent gate uses this
    to apply the write and clear the pending ask together, so a mid-write failure
    cannot lose an approval. When `conn` is given, the caller commits."""
    params = (entry.id, entry.kind, entry.subject, entry.content, evidence_dump(entry.evidence),
              entry.confidence, entry.provenance.value, _when(), entry.url)

    async def _do(c) -> None:
        await _begin(c)
        before = await _row(c, "structured", entry.id)
        await c.execute(_UPSERT_STRUCTURED_SQL, params)
        await _changed(c, "structured", entry.id, before, await _row(c, "structured", entry.id), note=change_note)

    if conn is not None:
        await _do(conn)
        return
    async with _db.get_db() as c:
        await _do(c)
        await c.commit()


def _change(r) -> dict:
    return {**dict(r), "diff": json.loads(r["diff"] or "{}")}


async def history(tbl: str, record: str, limit: int) -> list[dict]:
    """One record's change rows, newest first, since it was last forgotten: a forget ends its history."""
    async with _db.get_db() as c:
        cur = await c.execute(
            "SELECT * FROM changes WHERE tbl=?1 AND record=?2 AND seq > COALESCE((SELECT max(seq) FROM changes "
            "WHERE tbl=?1 AND record=?2 AND op='deleted'), 0) ORDER BY seq DESC LIMIT ?3", (tbl, record, limit))
        return [_change(r) for r in await cur.fetchall()]


async def last_who(tbl: str) -> dict[str, str | None]:
    """Who changed each record of `tbl` last: {id: principal} ('' = Ken itself; None = not known). For
    "tasks", a dependency added or removed is a change of the waiting task. One read for a whole list.
    ponytail: reads every row of the table's history; a max(seq) per record when it grows."""
    async with _db.get_db() as c:
        cur = await c.execute("SELECT CASE tbl WHEN 'task_deps' THEN json_extract(record, '$[0]') ELSE record END AS id, "
                              "principal FROM changes WHERE tbl IN (?, ?) ORDER BY seq",
                              (tbl, "task_deps" if tbl == "tasks" else tbl))
        return {r["id"]: r["principal"] for r in await cur.fetchall()}     # the newest row wins


async def changes_between(lo: int, hi: int, *, card: str | None = None) -> list[dict]:
    """The change rows committed in [lo, hi] (with `card`: only the ones that card made), newest first, each
    with the text of the task (a dependency: the waiting task) or the event it names, as `task` / `event`
    (None when it names neither)."""
    async with _db.get_db() as c:
        cur = await c.execute(
            "SELECT ch.*, t.text AS task, e.summary AS event FROM changes ch "
            "LEFT JOIN tasks t ON t.id = CASE ch.tbl WHEN 'tasks' THEN ch.record "
            "WHEN 'task_deps' THEN json_extract(ch.record, '$[0]') END "
            "LEFT JOIN events e ON ch.tbl = 'events' AND e.id = ch.record "
            f"WHERE ch.at BETWEEN ? AND ?{' AND ch.card = ?' if card is not None else ''} ORDER BY ch.at DESC, ch.seq DESC",
            (lo, hi, *((card,) if card is not None else ())))
        return [_change(r) for r in await cur.fetchall()]


_KEYS = {"links": ("src", "rel", "dst"), "task_deps": ("task", "depends_on")}   # a record's key columns


def _rewind(src: Path, dst: Path, at: int) -> None:
    """Copy the database at `src` into the file `dst` (it must exist), then set there each record that changed
    after `at` (valid time) as it stood at `at`. It existed if its newest created or deleted row at or before
    `at` is a creation; with none, if it has no such rows. Each field that a later row changed holds the `now`
    of its newest row at or before `at`, else the `was` of its first write. Not the order of the writes: a
    dated write can come after a write that happened later. A NOT NULL field keeps its value when no row
    knows an older one. Every removal but a dependency's is a forget, and a forget takes the values from the
    rows (db.unname): a blank creation is a forgotten life, so a forgotten record never comes back."""
    live, snap = sqlite3.connect(src, timeout=_db._BUSY_TIMEOUT_MS / 1000), sqlite3.connect(dst.absolute().as_uri() + "?mode=rw", uri=True)
    try:
        live.backup(snap)
        snap.execute("PRAGMA journal_mode = DELETE")            # the copy leaves no -wal file behind
        vf = "COALESCE(valid_from, at)"
        logs: dict[tuple, list] = {}
        for r in snap.execute(f"SELECT tbl, record, op, diff, at, {vf}, seq FROM changes WHERE (tbl, record) IN "
                              f"(SELECT tbl, record FROM changes WHERE {vf} > ?1) ORDER BY {vf}, seq", (at,)):
            logs.setdefault(r[:2], []).append((r[2], json.loads(r[3] or "{}"), r[4], r[5], r[6]))
        for (tbl, record), log in logs.items():
            where = " AND ".join(f"{k}=?" for k in _KEYS.get(tbl, ("id",)))
            key = json.loads(record) if tbl in _KEYS else [record]
            deps = tbl == "task_deps"                       # a dependency is all key: its rows never hold values
            life = [x for x in log if x[0] != "updated"]
            then = [x for x in life if x[3] <= at]
            if then:
                existed = then[-1][0] == "created" and (deps or bool(then[-1][1]))
            else:
                existed = not life or (deps and life[0][0] == "deleted")
            if not existed:
                snap.execute(f"DELETE FROM {tbl} WHERE {where}", key)
            elif deps:
                snap.execute("INSERT OR IGNORE INTO task_deps (task, depends_on, at) VALUES (?,?,?)",
                             (*key, then[-1][2] if then else log[0][2]))
            else:
                later = {f for _, diff, _, v, _ in log if v > at for f in diff if f in _db.FIELDS[tbl]}
                held: dict = {}
                for _, diff, _, v, _ in log:                    # (valid_from, seq) order: the newest at or before `at` wins
                    held.update({f: diff[f][1] for f in later & diff.keys() if v <= at})
                first = {f: next(d[f][0] for _, d, *_ in sorted(log, key=lambda x: x[4]) if f in d)
                         for f in later - held.keys()}
                notnull = {c[1] for c in snap.execute(f"PRAGMA table_info({tbl})") if c[3]}
                values = {f: x for f, x in (held | first).items() if x is not None or f not in notnull}
                if values:
                    snap.execute(f"UPDATE {tbl} SET {', '.join(f'{f}=?' for f in values)} WHERE {where}",
                                 [*values.values(), *key])
        snap.execute(f"DELETE FROM changes WHERE {vf} > ?", (at,))
        # a record's time of its last change: from the rows left
        snap.execute(f"UPDATE structured SET updated_at=COALESCE((SELECT max({vf}) FROM changes "
                     "WHERE tbl='structured' AND record=structured.id), updated_at) WHERE updated_at > ?", (at,))
        snap.commit()
    finally:
        live.close()
        snap.close()


@asynccontextmanager
async def as_of(at: int):
    """Every read in this block sees the ledger as it was at `at` (ms epoch, valid time): an owner-only copy of
    the database next to it, rewound through the changes table (_rewind), and removed after the block.
    ponytail: copies the whole file for each read; copy only the ledger tables if files grow large."""
    fd, name = tempfile.mkstemp(suffix=".as-of.db", dir=_db.db_path().parent)
    os.close(fd)
    path = Path(name)
    try:
        await asyncio.to_thread(_rewind, _db.db_path(), path, at)
        tok = _db.SNAPSHOT.set(path)
        try:
            yield
        finally:
            _db.SNAPSHOT.reset(tok)
    finally:
        path.unlink(missing_ok=True)


async def _unown(c, kind: str) -> None:
    """Tasks owned by a record being removed keep its name as given: still that person's,
    never silently the user's, and never taken over by a later record with the same slug. The name is the
    record's subject, else its title: a saved record's subject is often "you" (the gate's word for "about
    the user"), which is no one's name."""
    row = await (await c.execute("SELECT subject FROM structured WHERE id=?", (kind,))).fetchone()
    if row is not None:
        name = row["subject"] if row["subject"] not in (None, "", "you") else title_of(kind)
        for (tid,) in await (await c.execute("SELECT id FROM tasks WHERE owner=?", (kind,))).fetchall():
            await _update(c, "tasks", tid, "UPDATE tasks SET owner=? WHERE id=?", (name, tid))


def _fold(text: str) -> str:
    """Lowercase with no accents: 'José' and 'jose' are one name."""
    return "".join(ch for ch in unicodedata.normalize("NFKD", text.casefold()) if not unicodedata.combining(ch))


_NAMED = ("people", "projects", "orgs")       # the kinds whose title is a name that a chat says


def _names_of(kind: str, subject: str | None, parts: bool = True) -> set[str]:
    """The names of a named record that a chat may say, folded: its title and subject, and with `parts` for a
    person each part of them (Ruth, Lin). None for any other kind (a preference called "hours" is no name), and
    never a name under 3 letters or a common word, so a forget never hides every turn."""
    if kind.split(".", 1)[0] not in _NAMED:
        return set()
    full = {" ".join(re.findall(r"\w+", _fold(n))) for n in (title_of(kind), subject or "") if n.lower() != "you"}
    more = {w for n in full for w in n.split()} if parts and kind.startswith("people.") else set()
    return {n for n in full | more if len(n) >= 3 and n not in FIND_SKIP}


def _said(kind: str, subject: str | None, parts: bool = True) -> re.Pattern | None:
    """The names of _names_of as whole words in folded text (_fold); None when there are none."""
    names = _names_of(kind, subject, parts)
    if not names:
        return None
    return re.compile("|".join(r"\b" + r"\W+".join(map(re.escape, n.split())) + r"\b" for n in names))


def _ref_key(word: str, name: str) -> str:
    """The record key an entity ref {kind, name} gives: its kind word (person, people, project, ...) and the
    slug of its name, as captures.remember makes it."""
    from ..captures import _NS  # captures imports the store
    w = word.lower().strip()
    return f"{_NS.get(w) or next((ns for ns, noun in NOUN.items() if noun == w), w)}.{slug(name)}"


def _shows(v, kind: str, names: set[str] | frozenset = frozenset()) -> bool:
    """Some entity ref {kind, name} in a JSON tree is this record, by its key (_ref_key): an Ask turn's data or
    sources, a typed write's arguments (a remember, a forget, a hydrate item, a link). Another record's ref
    never counts by its name: a person called Atlas is not the project atlas. With `names` (_names_of), a bare
    string that is one of them whole counts too (a row's name, a commitment's owner)."""
    if isinstance(v, list):
        return any(_shows(x, kind, names) for x in v)
    if isinstance(v, str):
        return " ".join(re.findall(r"\w+", _fold(v))) in names
    if not isinstance(v, dict):
        return False
    if isinstance(v.get("kind"), str) and isinstance(v.get("name"), str):
        if _ref_key(v["kind"], v["name"]) == kind:
            return True
        v = {k: x for k, x in v.items() if k not in ("kind", "name")}
    return any(_shows(x, kind, names) for x in v.values())


_GONE = "[forgotten]"                     # what a forget leaves where it blanks raw text
# a turn a forget blanks: no question, answer, steps, data or sources (?1 = _GONE)
_BLANK_TURN = ("text=?1, reply=CASE WHEN reply IS NULL THEN NULL ELSE ?1 END, steps='[]', type='text', "
               "data=NULL, sources='[]'")
_PLAIN = ("reply_to", "outcome", "cards", "silent", "title", "type")   # the keys of an outbox body with no text


async def _unchat(c, kind: str, subject: str | None, upto: int | None = None) -> re.Pattern | None:
    """A forgotten record leaves Ask's turns. A turn whose data or sources show it (_shows), or whose question
    or answer says its whole name (_said, no parts), is blanked: first out of the search index for good
    (`unsearched`: a trigger takes its words out, and the fill skips it), then its question, answer, steps,
    data and sources (_BLANK_TURN). The row stays. A turn that says only a part of a person's name ("Ruth")
    leaves the index only (another Ruth may be meant), and a turn that tells the details without the name
    stays. `upto`: only the turns from then or before (an older forget, forgotten_before), with no part rule.
    Returns the whole-name pattern. ponytail: reads every turn; a forget is rare."""
    whole, part = _said(kind, subject, parts=False), _said(kind, subject) if upto is None else None
    names = _names_of(kind, subject, parts=False)
    blank, hide = set(), set()
    when = "" if upto is None else f" WHERE at <= {int(upto)}"
    for r in await (await c.execute(f"SELECT id, text, reply, type, data, sources, unsearched FROM chat_turns{when}")).fetchall():
        said, data = _fold(f"{r['text']}\n{r['reply'] or ''}"), json.loads(r["data"] or "null")
        if r["type"] == "person" and isinstance(data, dict):                # a person's view: its name is a person's
            data = {"kind": "person", **data}
        if _shows([data, json.loads(r["sources"] or "[]")], kind, names) or (whole and whole.search(said)):
            blank.add(r["id"])
        elif part and r["unsearched"] is None and part.search(said):
            hide.add(r["id"])
    for tid in blank | hide:
        await c.execute("UPDATE chat_turns SET unsearched=1 WHERE id=? AND unsearched IS NULL", (tid,))
    for tid in blank:
        await c.execute(f"UPDATE chat_turns SET {_BLANK_TURN} WHERE id=?2", (_GONE, tid))   # out of the index first
    return whole


def _blank(body: str) -> str:
    """An outbox body with no text: its ids and outcome stay, `text` and `question` say _GONE."""
    b = json.loads(body)
    return json.dumps({k: b[k] for k in _PLAIN if k in b} | {k: _GONE for k in ("text", "question") if b.get(k)})


async def _unsay(c, kind: str, said: re.Pattern | None, upto: int | None = None) -> None:
    """A forgotten record leaves the bus: the inbox and the outbox keep each write, card and answer as it came.
    Their text is blanked (_GONE); each row stays, with its ids and times.
    - inbox: the actions that made, changed or forgot it (the refs in the evidence of its change rows); the
      typed writes whose arguments name it by key (_shows: also a remember that a card said No to, a hydrate
      item, a link); a message (tell) that says its whole name (`said`); the answers to its cards.
    - outbox: the replies to those actions, and its cards: the ones its change rows went through, the ones on
      its key (save, update, forget, links), and the ones those actions raised.
    Only actions that ran: under the pump (db.RUN), each one sent up to the action it runs now (the pump runs
    them in order, so a write sent before the forget ran before it), else the handled ones. A write sent after
    the forget keeps its text and runs as sent. `upto`: only the rows from then or before (forgotten_before).
    ponytail: reads every inbox message and typed write; a forget is rare."""
    run = _db.RUN.get()
    ran = "handled=1" if run is None else f"seq <= {int(run)}"
    when = "" if upto is None else f" AND at <= {int(upto)}"
    made, cards, acts = set(), set(), set()
    for r in await (await c.execute("SELECT diff, evidence, card FROM changes WHERE tbl='structured' AND record=?",
                                    (kind,))).fetchall():
        for raw in (r["evidence"], *json.loads(r["diff"] or "{}").get("evidence", [])):   # a backfilled row: in diff
            made |= {e.ref for e in evidence_load(raw)}
        if r["card"]:
            cards.add(r["card"])
    for r in await (await c.execute(f"SELECT id, kind, text, {ran} AS ran FROM inbox WHERE kind IN ('tool', 'message') "
                                    f"AND text != ''{when}")).fetchall():
        if r["id"] in made:
            acts.add(r["id"])
        elif not r["ran"]:
            continue
        elif r["kind"] == "message":
            if said and said.search(_fold(r["text"])):
                acts.add(r["id"])
        else:
            try:
                if _shows(json.loads(r["text"]).get("args"), kind):
                    acts.add(r["id"])
            except (ValueError, AttributeError):
                pass
    marks = ",".join("?" * len(acts))
    await c.execute(f"UPDATE inbox SET text=? WHERE id IN ({marks})", (_GONE, *acts))
    for r in await (await c.execute(f"SELECT seq, body FROM outbox WHERE kind='advice' "
                                    f"AND json_extract(body, '$.reply_to') IN ({marks}){when}", (*acts,))).fetchall():
        cards |= set(json.loads(r["body"]).get("cards") or [])
        await c.execute("UPDATE outbox SET body=? WHERE seq=?", (_blank(r["body"]), r["seq"]))
    for r in await (await c.execute(f"SELECT seq, id, body FROM outbox WHERE kind='ask'{when}")).fetchall():
        if r["id"] in cards or kind in str(json.loads(r["body"]).get("target") or "").split(":"):
            cards.add(r["id"])
            await c.execute("UPDATE outbox SET body=? WHERE seq=?", (_blank(r["body"]), r["seq"]))
    await c.execute(f"UPDATE inbox SET text=? WHERE kind='action_response' AND {ran} AND text != ''{when} "
                    f"AND substr(token, instr(token, ':') + 1) IN ({','.join('?' * len(cards))})", (_GONE, *cards))


async def forgotten_before(conn) -> int:
    """For the forgets from before _unsay (once, db.init_db): each forgotten record leaves Ask's turns and the
    bus up to its last forget, by its key and its title only (its subject and its evidence are gone). Returns
    how many rows it changed. ponytail: reads every turn and inbox row once per forgotten record; one pass over
    them for all the records if a database holds many forgets."""
    n = conn.total_changes
    for kind, at in await (await conn.execute("SELECT record, max(at) FROM changes WHERE tbl='structured' "
                                              "AND op='deleted' GROUP BY record")).fetchall():
        await _unsay(conn, kind, await _unchat(conn, kind, None, upto=at), upto=at)
    return conn.total_changes - n


async def _forget(c, kind: str) -> bool:
    await _begin(c)
    for lk in await (await c.execute("SELECT * FROM links WHERE src=? OR dst=?", (kind, kind))).fetchall():
        await c.execute("DELETE FROM links WHERE src=? AND dst=? AND rel=?", (lk["src"], lk["dst"], lk["rel"]))
        await _changed(c, "links", _key(lk["src"], lk["rel"], lk["dst"]), dict(lk), None)   # links die with the record
    for (tid,) in await (await c.execute("SELECT id FROM tasks WHERE project=?", (kind,))).fetchall():
        await _update(c, "tasks", tid, "UPDATE tasks SET project=NULL WHERE id=?", (tid,))  # its tasks stay, on no project
    await _unown(c, kind)
    before = await _row(c, "structured", kind)
    said = await _unchat(c, kind, before["subject"] if before else None)
    if before is not None:
        await c.execute("DELETE FROM structured WHERE id=?", (kind,))
        await _changed(c, "structured", kind, before, None)
    await _unsay(c, kind, said)                                 # the inbox and outbox text, while the evidence holds
    await _db.unname(c, kind)                                   # a forget forgets: the values leave the changes table
    return before is not None


async def delete_structured(kind: str, *, conn=None) -> bool:
    """Retire a maintained belief. Returns whether a row was actually removed
    (the id is the kind — one belief per kind). Pass `conn` to run inside an existing
    transaction (the consent-approve-forget path deletes belief + pending together);
    when `conn` is given the caller commits."""
    if conn is not None:
        return await _forget(conn, kind)
    async with _db.get_db() as c:
        ok = await _forget(c, kind)
        await c.commit()
    await _db.checkpoint()                                      # the forgotten words leave -wal too
    return ok


def _entry(r) -> StructuredEntry:
    return StructuredEntry(id=r["id"], kind=r["kind"], subject=r["subject"], content=r["content"],
                           evidence=evidence_load(r["evidence"]), confidence=r["confidence"],
                           provenance=Provenance(r["provenance"]), updated_at=r["updated_at"], url=r["url"])


async def get_structured(prefix: str | None = None) -> list[StructuredEntry]:
    q, args = "SELECT * FROM structured", []
    if prefix:
        q += " WHERE kind LIKE ?"
        args.append(prefix + "%")
    async with _db.get_db() as c:
        cur = await c.execute(q, args)
        rows = await cur.fetchall()
    return [_entry(r) for r in rows]


# ── full-text search (db.SEARCHED): find, and Ask's recall of earlier turns ──

def _quoted(words: list[str]) -> str:
    """Words as one FTS5 string: user text never becomes query syntax (OR, NEAR, -, *, a column name)."""
    return '"' + " ".join(words).replace('"', '""') + '"'


# per table, the rows that hold any of the words: the exact phrase first, then bm25 (rare words weigh more) or the
# newest. Only the tables and kinds the caller may read; events live at `now`; Ask turns that ended by `now`.
_SEARCH = """SELECT src, rid FROM (
  SELECT r.src, r.rid, row_number() OVER (PARTITION BY r.src ORDER BY {exact} {order}) AS k
  FROM search s JOIN search_rows r ON r.n = s.rowid
  WHERE search MATCH :any AND CASE r.src
    WHEN 'tasks' THEN :tasks
    WHEN 'events' THEN :events AND EXISTS (SELECT 1 FROM events e WHERE e.id = r.rid AND (e.until IS NULL OR e.until >= :now))
    WHEN 'structured' THEN :kinds IS NULL OR substr(r.rid, 1, instr(r.rid, '.') - 1) IN (SELECT value FROM json_each(:kinds))
    WHEN 'chat_turns' THEN :turns AND EXISTS (SELECT 1 FROM chat_turns t WHERE t.id = r.rid AND t.status != 'working'
                                              AND t.at <= :now)
  END)
WHERE k <= :limit ORDER BY src, k"""


async def search(query: str, *, tasks: bool, events: bool, kinds: frozenset | None, turns: bool, bm25: bool,
                 limit: int = 20, now: int | None = None) -> dict[str, list]:
    """Full-text search over the index (db.SEARCHED): at most `limit` hits per table, best first. A hit holds at
    least one of the query's searchable words (find_words, unstemmed: the index stems), each also as a prefix;
    the exact phrase ranks first, then bm25, or with `bm25` False the newest (bm25 counts every row of the index,
    also the rows the caller may not see). `tasks` and `events` (live ones): whether to search them; `kinds`:
    the namespaces of the records to search (None = all); `turns`: Ask's turns that ended (the owner's only).
    Returns {tasks: [Task], events: [Event], structured: [StructuredEntry], chat_turns: [row]}."""
    out: dict[str, list] = {"tasks": [], "events": [], "structured": [], "chat_turns": []}
    words = find_words(query, stem=False)
    if not words:
        return out
    phrase = re.findall(r"[\w']+", norm(str(query)))
    args = {"any": " OR ".join(_quoted([w]) + "*" for w in words), "phrase": _quoted(phrase), "tasks": tasks,
            "events": events, "now": now or now_ms(), "kinds": None if kinds is None else json.dumps(sorted(kinds)),
            "turns": turns, "limit": limit}
    exact = "s.rowid IN (SELECT rowid FROM search WHERE search MATCH :phrase) DESC," if len(phrase) > 1 else ""
    async with _db.get_db() as c:
        hits = await (await c.execute(_SEARCH.format(exact=exact, order="s.rank" if bm25 else "s.rowid DESC"),
                                      args)).fetchall()
        for tbl, make in (("tasks", _task), ("events", _event), ("structured", _entry), ("chat_turns", dict)):
            ids = [h["rid"] for h in hits if h["src"] == tbl]
            rows = {r["id"]: r for r in await (await c.execute(
                f"SELECT * FROM {tbl} WHERE id IN ({','.join('?' * len(ids))})", ids)).fetchall()} if ids else {}
            out[tbl] = [make(rows[i]) for i in ids if i in rows]
    return out


# ── links: one hop between records, never a graph walk ──────────────────────

async def set_links(src: str, links: list[dict], *, evidence: list[Evidence] | None = None, conn=None) -> int:
    """Add `links` ({dst, rel}) between `src` and each dst, stored in the rel's fixed direction
    (contracts.orient). Adds, never replaces: a link is a fact that stands until a record is
    retired. A link to a record that does not exist (a dropped batch item) is skipped, so no
    link ever dangles. Returns how many were written."""
    rows = []
    for lk in links or []:
        o = orient(src, str(lk.get("dst") or ""), str(lk.get("rel") or "")) if lk.get("dst") and lk["dst"] != src else None
        if o is not None:
            rows.append((o[0], o[1], o[2], evidence_dump(evidence or []), now_ms()))
    if not rows:
        return 0
    sql = ("INSERT OR IGNORE INTO links (src, dst, rel, evidence, at) "
           "SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM structured WHERE id=?) "
           "AND EXISTS (SELECT 1 FROM structured WHERE id=?)")

    async def _do(c) -> int:
        n = 0
        for r in rows:
            if (await c.execute(sql, (*r, r[0], r[1]))).rowcount:
                n += 1
                await _changed(c, "links", _key(r[0], r[2], r[1]), None, {"evidence": r[3]})
        return n

    if conn is not None:
        return await _do(conn)
    async with _db.get_db() as c:
        n = await _do(c)
        await c.commit()
    return n


async def all_links() -> list[dict]:
    """Every link: [{src, dst, rel}]. One read for a caller that lists the whole world."""
    async with _db.get_db() as c:
        return [dict(r) for r in await (await c.execute("SELECT src, dst, rel FROM links")).fetchall()]


async def links_of(kinds: list[str]) -> list[dict]:
    """Every link that touches any of `kinds`, either end: [{src, dst, rel}]."""
    if not kinds:
        return []
    marks = ",".join("?" * len(kinds))
    async with _db.get_db() as c:
        cur = await c.execute(f"SELECT src, dst, rel FROM links WHERE src IN ({marks}) OR dst IN ({marks})",
                              (*kinds, *kinds))
        return [dict(r) for r in await cur.fetchall()]
