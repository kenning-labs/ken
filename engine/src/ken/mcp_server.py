"""Ken as an MCP server — the context engine's one interface for agents. Any session
(Claude Code, Codex, the Claude app through a connector, a long-running agent) reads the
user's world and reports back through the tools below; nothing here holds a model key or
writes memory directly. Reads hit the store. Every write is posted to the inbox and answered
by the engine — the single writer — with the TRUE outcome and the ids of the cards it raised.

Register once (stdio, same machine, same ~/.ken):
  claude mcp add ken -- ken-mcp

Or serve it over HTTP (`ken-mcp --http`, the `http:` section of config.yaml: host, port,
token, agent_tokens, max_body_bytes, rate_per_minute) and register from ANY machine, nothing
to install there:
  claude mcp add --transport http ken https://<your-host>/mcp --header "Authorization: Bearer <token>"
A client that cannot send a header (a claude.ai custom connector) uses the token as a path
prefix instead: https://<your-host>/t/<token>/mcp — the secret is then in a URL, so rotate it after.
`http.token` is the owner's token; `http.agent_tokens` ({name: token}) are agent tokens (read,
propose; their writes are world input); `ken token add` makes a caller with its own token and
rights (principals.py). Every tool and route needs one right, checked by `principals.allowed()`.
The same server answers `POST /` (text in, Ken's reply out — the iPhone Shortcut) and
`GET /today`, and for the owner's token only `/tokens`, `/secret-check` (Ken Cloud's Settings
and chat) and `/turns` (Ask, the owner's chat with Ken: ask.py). It also serves the web UI
(webui.py): its files to anyone, its data only to the owner, through a session cookie from
`POST /login`. The Bearer token is the only gate: set one before you
expose it. An app may also sign in to /mcp with OAuth (oauth.py): the owner picks on a consent page
which agent it acts as, and its token is then that agent's.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import functools
import hmac
import importlib.metadata
import inspect
import json
import os
import re
import secrets
import sys
import time
import urllib.parse
from collections import Counter
from contextvars import ContextVar
from datetime import date, datetime, timedelta

from . import __version__, ask, config, db, filters, principals
from .captures import BATCH
from .consent import gate
from .contracts import NOUN, VOLATILE, Action, ActionKind, RenderableKind, link_sentence
from .conversation import bus
from .kinds import defined as kinds_defined
from .kinds import plain as plain_kind
from .memory import store
from .util import GLUE as _GLUE
from .util import (
    display_name,
    family_words,
    find_words,
    local_ms,
    new_id,
    norm,
    now_ms,
    owner_label,
    real_ms,
    slug,
    title_of,
    when_label,
)

_MAX_TEXT = 2000
_MAX_SOURCE = 60
NO_REPLY = "(no reply yet — is an engine running? start it with `ken run`)"
QUEUED_NO_ENGINE = ("queued: the engine is not running, so this applies when the engine starts (`ken run`) — "
                    "do not retry it")
QUEUED = "queued: the engine is busy and applies this when it gets to it — do not retry it"
CARD_RAISED = "the built-in assistant raised a consent card — relay it to the user and decide(card_id, approved)"


def _blocked(kind: str) -> dict:
    """The answer to a text that holds a secret: its kind only, never the value."""
    return {"text": f"blocked: this holds a secret ({kind}). Ken stored nothing and sent nothing to a model. "
                    "Remove the secret and send it again.",
            "outcome": "secret_blocked", "secret": kind, "cards": [], "result": []}


# who is calling: the credential that authenticated sets the caller's channel (`mcp:user` = the
# owner's token, or stdio on their own machine; `mcp:agent:<id>` = any other principal) and its
# principal. What the caller may do is `principals.allowed()`, never the channel's shape.
_CALLER: ContextVar[str] = ContextVar("ken_caller", default="mcp:user")
_PRINCIPAL: ContextVar[principals.Principal | None] = ContextVar("ken_principal", default=None)
# the call comes from the Ken app itself: the owner with the `X-Ken-UI: 1` header (the HTTP gate sets it). Only
# such a call answers a card that adds an agent: an OAuth app is the owner too, and could else approve its own.
_APP: ContextVar[bool] = ContextVar("ken_app", default=False)
APP_ONLY = "answer this card in the Ken app"
OWNER_CLAIM = ("an agent you proposed as the owner gets its token in the Ken app: Agents, the agent, Make its token "
               "(shown once)")


def _caller() -> str:
    return _CALLER.get()


# the kinds this call may read (principals.readable): None = every kind. The tool guard and the routes set
# it; the reads below filter row by row with _can. A direct call from Ken's own code reads everything.
_READABLE: ContextVar[frozenset | None] = ContextVar("ken_readable", default=None)


def _can(kind: str) -> bool:
    r = _READABLE.get()
    return r is None or kind in r


def _can_record(kind: str) -> bool:
    """A structured record by its kind ("people.ruth"): its namespace must be readable."""
    return _can(kind.split(".", 1)[0])


async def _scoped(body: dict, keys: tuple, *, reason: bool = False) -> dict:
    """A write's answer. A caller that cannot read every kind gets only the outcome and the card ids:
    Ken's text can repeat any record. With `reason` (a typed write), it also gets the text of an `invalid`
    or a VOLATILE outcome: why its own input was refused (a field, a type, a kind, a note that tells today's
    state), never a record's text."""
    if principals.allowed(await _principal(), "read"):
        return {k: body.get(k) for k in keys if k in body}
    out = {"outcome": body.get("outcome"), "cards": body.get("cards") or []}
    return {**out, "text": body.get("text")} if reason and body.get("outcome") in ("invalid", VOLATILE) else out


async def _principal() -> principals.Principal | None:
    """The caller's principal: the one the HTTP gate resolved, else the one behind the channel
    (stdio on the owner's machine is the owner). None = no rights."""
    p = _PRINCIPAL.get()
    return p if p is not None else await principals.resolve(principals.id_of_channel(_caller()))


def _evidence(items, n: int = 3) -> list[dict]:
    """The refs behind a record, as stored: a permalink or an id, and the source tag."""
    return store.evidence_dicts(items, n)


def _slot(t, now: int) -> dict:
    """The slot on the wire: {slot: {start, minutes}} while it has not ended or it started today
    (local), with missed: true once it ended on an open task; an ended slot from an earlier day on an
    open task reads as unslotted, reported as {missed_slot: start}. Computed, never stored."""
    if not (t.slot_start and t.slot_minutes):
        return {}
    slot = {"start": _iso(t.slot_start), "minutes": t.slot_minutes, **({"by": "user"} if t.slot_by == "user" else {})}
    if t.slot_start + t.slot_minutes * 60_000 > now:
        return {"slot": slot}
    if _local_day(t.slot_start) == _local_day(now):
        return {"slot": {**slot, "missed": True} if t.status == "open" else slot}
    return {"missed_slot": _iso(t.slot_start)} if t.status == "open" else {}


def _local_day(ms: int):
    return datetime.fromtimestamp(ms / 1000).date()  # noqa: DTZ006 — local, by design


def _deps(t, deps: dict | None) -> dict:
    """{depends_on: [{id, text, status}], blocked} when the task waits on others; blocked while
    any of them is still open. Nothing when it waits on none."""
    ds = (deps or {}).get(t.id)
    return {"depends_on": ds, "blocked": any(d["status"] == "open" for d in ds)} if ds else {}


def _owner_type(owner: str | None) -> str | None:
    """Who a task's owner is: an agent (a principal that executes it), a person, or None (the user)."""
    return None if not owner else "agent" if owner.startswith("principal:") else "person"


def _task_row(t, now: int | None = None, deps: dict | None = None, **extra) -> dict:
    """One task on the wire, the same shape on every read: id, text, deadline, slot, project, owner
    (None = the user) and owner_type (person | agent), depends_on + blocked (when it waits on others),
    evidence."""
    return {"id": t.id, "text": t.text, "deadline": _deadline(t.deadline), **_slot(t, now or now_ms()),
            "project": title_of(t.project) if t.project else None, "owner": owner_label(t.owner),
            "owner_type": _owner_type(t.owner), **_deps(t, deps), "evidence": _evidence(t.evidence), **extra}


def _tag(source: str) -> str:
    """`source` is model-written: one line, short, so the tag stays a tag."""
    return " ".join(str(source or "").split())[:_MAX_SOURCE] or "an agent"


async def _post(kind: ActionKind, text: str, *, meta: dict | None = None,
                timeout: float = 120.0, channel: str | None = None, token: str = "",
                anchor: str | None = None) -> dict:
    """Post one inbound action and wait for the engine's structured answer to THAT action
    (matched on the action id the engine echoes back), so a nudge or a turn typed elsewhere
    is never handed back as the answer. The body carries `text`, `outcome`, `result` and the
    ids of the cards this action raised. A card raised with no reply (the reconciler went silent because
    the card IS the answer) is reported by id, never as a timeout. A text (or a meta value) that
    holds a secret is answered `secret_blocked` here: it is never stored and never reaches a model."""
    if found := filters.secret(text, *(meta or {}).values()):
        return _blocked(found)
    action_id = new_id()
    start = await bus.last_seq(bus.MAIN)
    p = await _principal()
    await bus.append_action(Action(id=action_id, conversation_id=bus.MAIN, kind=kind,
                                   channel=channel or _caller(), text=text, meta=meta or {},
                                   token=token, anchor=anchor, at=now_ms(), principal=p.id if p else ""))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for _, r in await bus.read_outbox(bus.MAIN, start):
            body = dict(r.body or {})
            if r.kind is RenderableKind.ADVICE and body.get("reply_to") == action_id:
                if "cards" not in body:
                    body["cards"] = await gate.cards_for(action_id, bus.MAIN)
                return body
        await asyncio.sleep(0.4)
    cards, questions = await gate.cards_for(action_id, bus.MAIN), await gate.questions_for(action_id)
    if cards or questions:
        return {"text": CARD_RAISED, "outcome": "pending", "cards": cards, "result": [],
                **({"questions": questions} if questions else {})}
    # the action stays in the inbox and applies when the engine gets to it: report it as
    # queued, never as a failure, so a client does not retry it into a duplicate
    return {"text": QUEUED if db.engine_is_running() else QUEUED_NO_ENGINE,
            "outcome": "queued", "cards": [], "result": []}


async def reply_to(text: str, channel: str, timeout: float = 120.0) -> str:
    """Plain-text talk-and-wait for the phone Shortcut: Ken's reply, or the card notice."""
    # a caller that may write as the owner (a phone Shortcut, a device) speaks as the owner: it may move a slot they set by hand
    meta = {"provenance": "user"} if principals.allowed(await _principal(), "as-owner") else None
    body = await _post(ActionKind.MESSAGE, text, channel=channel, meta=meta, timeout=timeout)
    if not principals.allowed(await _principal(), "read"):        # a scoped caller: the outcome only
        cards = body.get("cards") or []
        return f"outcome: {body.get('outcome')}" + (f"; cards: {', '.join(cards)}" if cards else "")
    return str(body.get("text") or (CARD_RAISED if body.get("cards") else NO_REPLY))


async def tell(text: str, source: str = "a coding session", timeout: float = 90.0,
               task_id: str = "", provenance: str = "agent", ref: str = "", at: str = "") -> str:
    """Free text to the reconciler, tagged with its source. With `task_id` it is a
    REPORT on that task: stored as an event with ref = task id, and the reconciler decides close, move
    or follow-up. `at` (local ISO date or datetime) = when the text was SAID: the reconciler resolves its
    relative dates against it and events default to it; empty = now. (`KEN_NOW` freezes the
    engine's clock for tests and benchmarks — see util.now_ms.) Returns the structured result
    as JSON: text, outcome, result, cards."""
    text = " ".join(str(text or "").split())[:_MAX_TEXT]
    if not text:
        return json.dumps({"text": "nothing to tell", "outcome": "empty", "cards": [], "result": []})
    meta = {"source": _tag(source), "provenance": provenance}
    if str(at or "").strip():
        try:
            meta["at"] = local_ms(at)
        except (ValueError, TypeError):
            return json.dumps({"text": f"`at` must be a local ISO date or datetime like 2026-03-11 or "
                                       f"2026-03-11T09:30, not {str(at)[:40]!r}; nothing was told",
                               "outcome": "invalid", "cards": [], "result": []})
    if task_id:
        meta["task_id"] = str(task_id)
    if ref:
        meta["ref"] = str(ref)[:2000]
    body = await _post(ActionKind.MESSAGE, f"(via {_tag(source)}) {text}", meta=meta, timeout=timeout)
    return json.dumps(await _scoped(body, ("text", "outcome", "cards", "result", "summary", "secret", "questions")))


async def typed(tool: str, args: dict, *, source: str = "", provenance: str = "agent",
                timeout: float = 60.0, ref: str = "", own: bool = False) -> str:
    """One typed write through the inbox: no model turn, judged, answered with the true
    outcome and the cards it raised. `ref` (a permalink) becomes the write's evidence ref.
    The note of a person, a project or an asset is stored as sent, so the gate checks it: a note
    that tells how the thing is today is refused as VOLATILE. `own`: the owner's own tap in
    the app, which is not checked. No MCP tool sets it."""
    meta = {"source": _tag(source) if source else "", "provenance": provenance}
    if ref:
        meta["ref"] = str(ref)[:2000]
    if own:
        meta["own"] = True
    body = await _post(ActionKind.TOOL, json.dumps({"tool": tool, "args": args}), meta=meta, timeout=timeout)
    return json.dumps(await _scoped(body, ("text", "outcome", "cards", "result", "secret", "questions"), reason=True))


# ── reads: straight from the store, no model, no engine ───────────────────────────────

def _iso(ms: int | None) -> str | None:
    return datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%dT%H:%M") if ms else None  # noqa: DTZ006


LANES = ("overdue", "today", "this week", "someday")


def _date_only(ms: int) -> bool:
    """A task due at local 00:00 or 09:00 carries a DAY, not a time (the date-only convention, as
    util.gone(): a date alone is stored at 09:00 for the morning nudge): due for that whole day."""
    d = datetime.fromtimestamp(ms / 1000)  # noqa: DTZ006 — local wall clock, by design
    return (d.hour, d.minute, d.second) in ((0, 0, 0), (9, 0, 0))


def _deadline(ms: int | None) -> str | None:
    """A deadline on the wire: a date alone ("2026-12-03") for a day, else a local ISO datetime."""
    return None if not ms else _iso(ms)[:10] if _date_only(ms) else _iso(ms)


def _lanes(tasks, now: int) -> dict[str, list]:
    """The open tasks in deadline lanes: past → overdue, the rest of today → today, within 7 days
    → this week, later or no deadline → someday. A date-only task is due for its whole day."""
    day_end = int(datetime.fromtimestamp(now / 1000).replace(hour=23, minute=59, second=59).timestamp() * 1000)  # noqa: DTZ006
    out: dict[str, list] = {label: [] for label in LANES}
    for t in tasks:
        due = t.deadline
        if due and _date_only(due):
            due = min(due + 86_400_000 - 1, int(datetime.fromtimestamp(due / 1000)  # noqa: DTZ006
                                               .replace(hour=23, minute=59, second=59).timestamp() * 1000))
        lane = ("someday" if not due else "overdue" if due < now else "today" if due <= day_end
                else "this week" if due - now <= 7 * 86_400_000 else "someday")
        out[lane].append(t)
    return out


def _due_label(t, now: int, *, overdue: bool) -> str:
    """A task's due label: '⏰ Sat 6pm · 12d overdue', 'due Fri' for a date-only task, '' for none."""
    if not t.deadline:
        return ""
    if _date_only(t.deadline):
        d = datetime.fromtimestamp(t.deadline / 1000)  # noqa: DTZ006 — local, by design
        label = f"due {d:%a}" if now - t.deadline < 6 * 86_400_000 else f"due {d:%a %b} {d.day}"
        return f"{label} · {_age(t.deadline + 86_400_000, now)}" if overdue else label
    label = f"⏰ {when_label(t.deadline, now)}"
    return f"{label} · {_age(t.deadline, now)}" if overdue else label


def _age(ms: int, now: int) -> str:
    d = (now - ms) // 86_400_000
    if d >= 1:
        return f"{d}d overdue"
    h = (now - ms) // 3_600_000
    return f"{h}h overdue" if h >= 1 else "just now"


async def today(now: int | None = None) -> str:
    """The open tasks in deadline lanes, as plain text (the phone Shortcut's view)."""
    now = now or now_ms()
    out: list[str] = []
    lanes = _lanes(await store.open_tasks(), now)
    for label in LANES:
        if lanes[label]:
            out.append(f"{label}:")
            out += [f"  - {t.text}" for t in lanes[label]]
    return "\n".join(out) or "Nothing open. Clear."


DIGEST_CARDS = 8                 # a phone push stays under ~4 KB (ntfy's message cap) at this many


_ACT_SHOW = {   # act:<verb>: question, yes, no, done if yes, done if no, what a yes does, what a no does
    "discard": ("Drop this task?", "Drop it", "Keep it", "Dropped the task", "Kept the task",
                "Ken drops the task", "The task stays open"),
    "mark_done": ("Mark this task done?", "Mark it done", "Not yet", "Marked it done", "Left it open",
                  "Ken marks the task done", "The task stays open"),
    "reschedule": ("Move this task?", "Move it", "Leave it", "Moved the task", "Left it where it was",
                   "Ken moves the task", "The task stays where it is"),
    "assign": ("Hand this task over?", "Hand it over", "Keep it", "Handed it over", "Kept it",
               "The task goes to its new owner", "You keep the task"),
    "link_tasks": ("Link these tasks?", "Link them", "No", "Linked them", "Left them apart",
                   "Ken links the tasks", "The tasks stay apart"),
}


def card_show(kind: str, subject: str | None, existing: str | None) -> dict:
    """What a card asks, in plain words, with buttons that name the action, the receipt each one gives and
    what each one does: {question, yes, no, done: [if yes, if no], effect: [a yes does, a no does]}. `done`
    is past tense (after the answer), `effect` present tense (before it). Any client can show it as is."""
    def out(q, yes, no, did_yes, did_no, eff_yes, eff_no):
        return {"question": q, "yes": yes, "no": no, "done": [did_yes, did_no], "effect": [eff_yes, eff_no]}
    if kind.startswith("identity:"):                  # identity:<target kind>:<own kind>; No asks again, as a new record
        target = kind.split(":", 2)[1]
        other, ns = display_name(target), target.split(".", 1)[0]
        if ns == "people":
            return out(f"Is this {other}?", "Yes, the same", "No, someone else", f"Added it to {other}",
                       "Ken asks again, as a new record", f"Ken adds it to {other}", "Ken asks again, as a new record")
        noun = gate._NOUN.get(ns, "record")
        return out(f"Same {noun} as {other}?", f"Yes, the same {noun}", f"No, a different {noun}",
                   f"Added it to {other}", "Ken asks again, as a new record", f"Ken adds it to {other}",
                   "Ken asks again, as a new record")
    if kind.startswith("agent:"):                     # a new caller of Ken (propose_agent): Yes or No, no edit
        name = kind.split(":", 1)[1]
        return out(f"Add the agent {name}?", "Add it", "Don't add it", f"Added the agent {name}", "Did not add it",
                   f"Ken adds {name} with these rights and no token; the agent that asked takes its token once",
                   "Nothing is made")
    if kind.startswith("links:"):                     # links only; the note stays as it is
        return out(f"Link {subject}?", "Yes, link it", "No, skip it", f"Linked {subject}", "Skipped it",
                   f"Ken links {subject}; its note stays", "Nothing changes")
    noun = gate._NOUN.get(kind.split(".", 1)[0], "note")
    if existing is not None:
        if not subject:                               # a topic or a preference: say what kind of thing changes
            return out(f"Update this {noun}?", "Yes, update", "No, keep it", f"Updated the {noun}", f"Kept the {noun}",
                       f"The new value replaces the {noun}", f"The {noun} stays as it is")
        who = subject
        return out(f"Update what Ken knows about {who}?", "Yes, update", "No, keep it", f"Updated {who}",
                   f"Kept {who} as it was", f"The new value replaces what Ken knows about {who}", f"{who} stays as it is")
    if kind.startswith("act:"):
        verb = kind.split(":", 2)[1]
        return out(*_ACT_SHOW.get(verb, (gate._card_label(kind, None)[0], "Yes", "No", "Done", "Not done",
                                         "Ken does it", "Nothing changes")))
    if kind.startswith("task:"):
        return out("Add this task?", "Yes, add it", "No, skip it", "Added the task", "Skipped the task",
                   "Ken adds the task", "Nothing is added")
    if kind.startswith("event:"):
        return out("Log this?", "Yes, log it", "No, skip it", "Logged it", "Skipped it", "Ken logs it", "Nothing is logged")
    if kind.startswith("batch:"):
        return out("Save these?", "Save them", "Drop them all", "Saved them", "Dropped them",
                   "Ken saves them all", "Ken drops them all")
    if kind.startswith("retire:"):
        return out("Forget this?", "Forget it", "Keep it", "Forgot it", "Kept it", "Ken forgets it", "Ken keeps it")
    if subject:
        return out(f"Save this about {subject}?", "Yes, save it", "No, skip it", f"Saved it to {subject}", "Skipped it",
                   f"Ken saves it to {subject}", "Nothing is saved")
    return out(f"Save this {noun}?", "Yes, save it", "No, skip it", f"Saved the {noun}", "Skipped it",
               f"Ken saves the {noun}", "Nothing is saved")


def render_card(c: dict) -> str:
    """One card as plain lines, for the digest and `ken cards`: the title says what a Yes
    does (an update names the value it replaces), then the question, the note's first line,
    the batch items, the id."""
    title = gate._card_label(c["kind"], c.get("existing"))[0]
    out = [f"[{title}] {c['question']}"]
    if c.get("existing") is not None:
        out.append(f"   now: {c['existing']}")
    if c.get("url"):
        out.append(f"   url: {c['url']}")
    for lk in c.get("links") or []:
        out.append(f"   link: {lk['rel']} \u2192 {lk['name']}")
    if c.get("note"):
        out.append("   " + str(c["note"]).splitlines()[0])
    if c.get("items"):
        out += ["   " + ln for ln in gate._batch_note(c["items"]).splitlines()]
    if a := c.get("agent"):
        out.append(f"   rights: {', '.join(a['rights'])}" + (f" · platform: {a['platform']}" if a.get("platform") else ""))
        out += [f"   first: {t}" for t in a.get("commitments") or []]
        out.append(f"   {APP_ONLY}")
    out.append(f"   id {c['card_id']}")
    return "\n".join(out)


async def pending_digest(channel: str | None = None) -> str:
    """The open cards as short plain text — what a scheduled host routine, a phone Shortcut or
    `ken push` delivers at 09:00. Empty string when nothing waits (so nothing is sent); capped
    at DIGEST_CARDS cards so a backlog never turns the message into an attachment. `channel` = only the
    cards that caller raised (a caller with no `decide` right)."""
    cards = await pending_cards(channel=channel)
    if not cards:
        return ""
    n = len(cards)
    out = [f"Ken · {n} open question{'s' if n > 1 else ''}"]
    for i, c in enumerate(cards[:DIGEST_CARDS], 1):
        out.append(f"{i}. " + render_card(c))
    if n > DIGEST_CARDS:
        out.append(f"… and {n - DIGEST_CARDS} more: ken cards")
    out.append("Answer in any Ken-connected agent (decide), or: ken decide <id> yes|no")
    return "\n".join(out)


_SHOWN = gate.SHOWN     # a card held for its agent's answer first (ask-back, gate.clarify) is not the owner's yet


async def pending_count(conversation_id: str = bus.MAIN) -> int:
    async with db.get_db() as c:
        cur = await c.execute("SELECT COUNT(*) FROM pending WHERE conversation_id=?" + _SHOWN, (conversation_id, now_ms()))
        return int((await cur.fetchone())[0])


def _parsed(content: str | None):
    """Stored JSON content as data; None when there is none or it does not parse."""
    try:
        return json.loads(content) if content else None
    except ValueError:
        return None


async def pending_cards(conversation_id: str = bus.MAIN, *, channel: str | None = None) -> list[dict]:
    """The open cards, oldest first. `channel` (an agent token's caller tag): only the cards that channel's
    own writes raised, also the ones held for its answer; None: every card the user answers now (the user's
    view: a card held for its agent's answer first shows after that, gate.ASK_BACK_MS)."""
    async with db.get_db() as c:
        cur = await c.execute(
            "SELECT ask_id, kind, content, ask_type, author, action_id, meta, created_at, "
            "origin, existing_snapshot, evidence, raised_by FROM pending WHERE conversation_id=?"
            + (" AND raised_by=?" if channel is not None else _SHOWN) + " ORDER BY created_at",
            (conversation_id, channel if channel is not None else now_ms()))
        rows = await cur.fetchall()
    defined = await kinds_defined() if rows else {}          # a card about an idea says "Save idea"
    held = {e.kind: e.content for e in await store.get_structured()} if rows else {}
    out = []
    for r in rows:
        meta = json.loads(r["meta"]) if r["meta"] else {}
        kind, about = r["kind"], _card_record(r["kind"])
        # the value a yes changes, only for a caller that may read the record the card is about: a judge
        # conflict's snapshot, else the record as Ken holds it (None: a new record)
        seen = _can_record(about)
        existing = gate._snapshot_content(r["existing_snapshot"]) if seen else None
        current = existing if existing is not None else held.get(about) if seen else None
        plain = ":" not in kind                       # a record write: a held value makes it an update
        # the same title + named subject the in-engine card carries: "Save person" / "Bram Okafor",
        # so a card about a person is never an anonymous description on any surface
        title, derived = gate._card_label(kind, current if plain else existing)
        who = principals.id_of_channel(r["raised_by"]) or "ken"   # as `who` in changes(): 'ken' = Ken itself
        # a definition or a record of a defined kind is stored as JSON: the card says it in words
        card = {"card_id": r["ask_id"], "question": plain_kind(kind, r["content"], defined), "kind": kind, "title": title,
                "type": r["ask_type"] or "belief", "raised_by": r["author"], "existing": plain_kind(about, existing, defined),
                "who": who, "current": plain_kind(about, current, defined),
                "links": [{"rel": lk.get("rel"), "name": lk.get("name") or lk.get("dst")} for lk in meta.get("links") or []
                          if _can_record(str(lk.get("dst") or ""))],   # never the name of a record it may not read
                "url": meta.get("url"),
                # a topic or a preference has no heading of its own: its record name stands in
                "task_id": meta.get("task_id"),
                "subject": meta.get("to") or derived or (display_name(kind) if plain and "." in kind else None),
                "note": meta.get("context"), "action_id": r["action_id"],
                "evidence": _evidence(store.evidence_load(r["evidence"])),
                "at": _iso(r["created_at"]),
                "answer": "decide(card_id, approved=true|false, edited='')"}
        card["show"] = card_show(kind, card["subject"], current if plain else existing)
        if plain and kind.split(".", 1)[0] in ("kinds", *defined):   # the JSON too, parsed: to show it, or to edit it
            card["json"] = {"proposed": _parsed(r["content"]), "current": _parsed(current)}
        if who not in ("ken", principals.OWNER_ID):         # the agent that asked reads the answer in its events
            card["show"]["effect"][1] += f"; {who} is told"
        if r["ask_type"] == "agent":                        # the agent to add, as it is proposed: Yes or No
            card["note"] = meta.get("why")
            card["agent"] = {**{k: meta.get(k) for k in ("name", "rights", "platform", "why", "commitments")},
                             "proposed_by": who}
            card["answer"] = f"{APP_ONLY}: decide() from any other client is refused"
        if r["ask_type"] == "batch":
            card["items"] = meta.get("items") or []
            card["answer"] = ("ask keep / edit / drop per item, then decide(card_id, true, edited="
                              "'[{\"name\": …, \"note\": …}, {\"name\": …, \"drop\": true}]') "
                              "— items you leave out are kept as proposed; approved=false drops all")
        out.append(card)
    return out


HYDRATE_PLAN = [
    ("people: everyone the user exchanged direct messages with in the last 30 days (Slack DMs, "
     "email threads, shared docs, code reviews) — one line each: who they are to the user"),
    ("projects: docs, drives, channels and repos with activity in the last 30 days — one line each: "
     "what it is and why it matters"),
    "calendar: recurring meetings in the next 14 days — each one names a person or a project, not an event",
    "preferences: standing preferences the user has already stated to you (tools, hours, style)",
    ("assets: the docs, sheets, folders, repos and dashboards each project lives in — with the url and a link "
     "{kind: project, name, rel: part_of}; link a project's people with rel member or owner"),
]


def _hydrate_done() -> str:
    """What the app says to the user after the last batch is decided: the set-up is over, and where to see it.
    KEN_APP_URL (optional) = the address of a web app that shows the world (a host sets it; a plain install has none)."""
    url = (os.environ.get("KEN_APP_URL") or "").strip()
    where = f"Go back to Ken to see it: {url}" if url else "Ask me anything about it."
    return ("After the last card is decided, end with exactly one short line to the user: "
            f"'Your world is ready. {where}' Then stop: do not start new work.")


async def hydrate(items: str | list = "", source: str = "hydrate", provenance: str = "agent") -> str:
    """No items: the sweep plan for a fresh world plus progress on a partial one. With items
    (a JSON list of {kind, name, note}, at most ten): one batch through the engine — into an
    empty namespace it skips the judge and comes back as ONE card; into a filled one each
    item is judged like `remember`."""
    if not items:
        counts = Counter(e.kind.split(".", 1)[0] for e in await store.get_structured())
        open_batches = [c["card_id"] for c in await pending_cards() if c["type"] == "batch"]
        have = {ns: counts.get(ns, 0) for ns in ("people", "projects", "preferences", "facts", "assets")}
        return json.dumps({
            "plan": HYDRATE_PLAN,
            "have": have,
            "state": "fresh" if not any(have.values()) else "partial",
            "open_batches": open_batches,
            "batch_size": BATCH,
            "send": "hydrate(items='[{\"kind\": \"person|project|preference|fact\", \"name\": …, "
                    "\"note\": \"one complete sentence\"}, …]') — then relay the card and decide it. A note "
                    "says what stays true for months: what the thing is, why it matters, where to look (a link). "
                    "It never tells how the thing is today: no count, version, list of contents, progress or "
                    f"'not yet' state. Ken leaves out an item whose note does ({VOLATILE}).",
            "when_done": _hydrate_done(),
        })
    if isinstance(items, str):
        try:
            items = json.loads(items)
        except ValueError:
            return json.dumps({"outcome": "invalid", "text": "items must be a JSON list of {kind, name, note}"})
    return await typed("hydrate", {"items": items}, source=source, provenance=provenance)


TASK_STATUSES = ("open", "done", "dropped", "all")


def _day_start(now: int) -> int:
    """Local midnight of the day `now` falls in, ms epoch."""
    return int(datetime.fromtimestamp(now / 1000).replace(hour=0, minute=0, second=0,  # noqa: DTZ006 — local
                                                          microsecond=0).timestamp() * 1000)


def _as_of_ms(s: str) -> int:
    """`as_of` -> ms epoch: a datetime as given; a date alone (2020-01-05 or 20200105) is its last ms, local."""
    try:
        day = date.fromisoformat(s)
    except ValueError:
        return local_ms(s)
    return local_ms((day + timedelta(days=1)).isoformat()) - 1


def _dated(read):
    """`read` with an `as_of` too (a local ISO date or datetime; a date alone = the end of that day): its answer
    from the ledger as it was then (store.as_of), with `now` = then. Only for a caller that may decide: a past
    state shows the values that later changes replaced, which changes() shows only as `was` to such a caller."""
    takes_now = "now" in inspect.signature(read).parameters

    @functools.wraps(read)
    async def dated(*args, as_of: str = "", **kwargs) -> str:
        s = str(as_of or "").strip()
        if not s:
            return await read(*args, **kwargs)
        if await _viewer() is not None:
            return json.dumps({"outcome": "forbidden", "text": FORBIDDEN.format("decide") + " for as_of"})
        try:
            at = min(_as_of_ms(s), now_ms())
        except (ValueError, TypeError):
            return json.dumps({"error": f"as_of must be a local ISO date or datetime, not {s[:40]!r}"})
        if takes_now:
            kwargs.setdefault("now", at)
        async with store.as_of(at):
            return await read(*args, **kwargs)
    return dated


@_dated
async def tasks(filter: str = "", now: int | None = None, status: str = "open", since: str = "",
                owner: str = "", mine: bool = False) -> str:
    """Open tasks with id, due, age, project, evidence, their deadline lane and their last report; plus how
    many questions wait for the user. `filter`: a lane name, or a substring of the text or the project.
    `status`: open (default) | done | dropped | all — closed rows carry status, completed, drop_reason.
    `since`: a local ISO date; closed rows only when closed (else created) at or after it.
    `owner`: only one owner's tasks — a principal id, a person's name, or 'me' (the user's own).
    `mine`: only the caller's own tasks, by its principal (the owner's: the user's own); it wins over `owner`.
    With status=all, each row also has who changed it last (`who`, `by`, as in changes())."""
    now = now or now_ms()
    if mine:                                                 # by the token, never by a name the caller sends
        p = await _principal()
        owner = "me" if p and p.id == principals.OWNER_ID else f"principal:{p.id if p else ''}"   # no principal: none
    want = " ".join(str(owner or "").split()).lower()

    def owned(t) -> bool:
        if not want:
            return True
        if want in ("me", principals.OWNER_ID):
            return not t.owner
        if want.startswith("principal:"):                    # an agent exactly, never a person of that name
            return t.owner == want
        return (owner_label(t.owner) or "").lower() == want

    status = str(status or "open").strip().lower()
    if status not in TASK_STATUSES:
        return json.dumps({"error": f"status must be one of {', '.join(TASK_STATUSES)}, not {status[:20]!r}"})
    try:
        lo = local_ms(since) if str(since or "").strip() else 0
    except ValueError:
        return json.dumps({"error": f"since must be a local ISO date, not {str(since)[:20]!r}"})
    deps = await store.deps_map()
    all_open = await store.open_tasks() if status in ("open", "all") else []
    lanes = _lanes(all_open, now)
    f = (filter or "").strip().lower()
    notes = {e.kind: f"{title_of(e.kind)} {e.content}".lower() for e in await store.get_structured("projects.")}
    words = find_words(f)

    def hit(t) -> bool:
        """The filter as a phrase in the text or project, or every word of it in the text, the
        project's name or the project's note ('launch' finds the tasks of the launch project)."""
        project = title_of(t.project) if t.project else ""
        if f in t.text.lower() or f in project:
            return True
        hay = f"{norm(t.text)} {notes.get(t.project, '')}"
        return bool(words) and all(w in hay for w in words)

    rows = []
    lanes_all = [(label, t) for label in LANES for t in lanes[label]]
    missed = bool(f) and f not in LANES and status == "open" \
        and lanes_all and not any(hit(t) for _, t in lanes_all)
    for label, t in lanes_all:
        if (f and not missed and f != label and not hit(t)) or not owned(t):
            continue
        rows.append(_task_row(t, now, deps, lane=label,
                              age=_due_label(t, now, overdue=(label == "overdue")) or None,
                              created=_iso(t.created_at), **({"status": "open"} if status == "all" else {})))
    if status != "open":
        for t in await store.tasks_by_status(("done", "dropped") if status == "all" else (status,)):
            if (f and not hit(t)) or (t.completed_at or t.created_at or 0) < lo or not owned(t):
                continue
            rows.append(_task_row(t, now, deps, status=t.status, completed=_iso(t.completed_at),
                                  created=_iso(t.created_at),
                                  **({"drop_reason": t.drop_reason} if t.status == "dropped" else {})))
    if status == "all":                                      # the ledger's view: who changed each one last
        last, me = await store.last_who("tasks"), await _viewer()
        owners = await _as_owner(last.values())
        for r in rows:
            r.update(_who(last.get(r["id"]), owners, me))
    # the day page's view: today's slots, by start (ahead, in progress or missed)
    day = datetime.fromtimestamp(now / 1000).strftime("%Y-%m-%d")  # noqa: DTZ006 — local, by design
    slotted = sorted((r for r in rows if (r.get("slot") or {}).get("start", "").startswith(day)),
                     key=lambda r: r["slot"]["start"])
    # today's done slots stay on the day page's timeline after a reload
    midnight = _day_start(now)
    done = sorted((t for t in await store.done_since(midnight)
                   if t.slot_start and t.slot_minutes and midnight <= t.slot_start < midnight + 86_400_000),
                  key=lambda t: t.slot_start)
    done_slots = [_task_row(t, now, deps, status="done", slot={"start": _iso(t.slot_start), "minutes": t.slot_minutes, **({"by": "user"} if t.slot_by == "user" else {})})
                  for t in done]
    # a filter that misses the open tasks may name a CLOSED one ("is the draft still to do?"): say so
    closed = [_task_row(t, now, deps, status=t.status, completed=_iso(t.completed_at))
              for t in await store.tasks_by_status(("done", "dropped")) if hit(t)][:10] if missed else []
    every = [*rows, *done_slots, *closed]
    reports = await store.last_reports([r["id"] for r in every]) if _can("events") else {}
    for r in every:
        ev = reports.get(r["id"])
        r["last_report"] = {"what": ev.summary, "when": _iso(ev.at)} if ev else None
    return json.dumps({"tasks": rows, "today_slots": [r["id"] for r in slotted], "done_slots": done_slots,
                       **({"closed_matches": closed} if closed else {}),
                       "open_questions": await pending_count(),
                       "hint": (f"the filter {f!r} matched no open task, so every open task is listed"
                                + ("; closed_matches are done or dropped tasks it matched; " if closed else "; ")
                                if missed else "")
                               + "call get_context(task_id) before working on a task; "
                               "call pending() when open_questions > 0"})


_STOP = {"the", "a", "an", "and", "or", "to", "of", "for", "in", "on", "at", "by", "with", "from",
         "while", "when", "if", "my", "our", "his", "her", "their", "this", "that", "is", "are",
         "buy", "decide", "call", "review", "send", "fix", "write", "read", "start", "finish",
         "pay", "book", "order", "check", "ask", "plan", "prepare", "put", "do", "get"}
_MONTHS = {m.lower() for m in ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December", "Jan", "Feb", "Mar", "Apr", "Jun", "Jul", "Aug", "Sep", "Sept", "Oct", "Nov", "Dec", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]}


def _names_in(text: str) -> list[str]:
    """Capitalised tokens that could be a person, place or project — the computed gap
    candidates. Never the first word (sentence case), never a month or weekday."""
    words = re.findall(r"[A-Za-z][\w'-]+", text)
    out: list[str] = []
    for i, w in enumerate(words):
        if i == 0 or not w[0].isupper() or w.lower() in _STOP or w.lower() in _MONTHS:
            continue
        if any(ch.isdigit() for ch in w):          # Q4, KR5, v4, O2: a label, never a person
            continue
        if w not in out:
            out.append(w)
    return out


def _title(e) -> str:
    return title_of(e.kind)


NOTE_CAP = 400                   # a context answer carries the gist; who_is(name) has the whole note
HISTORY_CAP = 20                 # who_is: an entry's newest changes


def _clip(text: str, cap: int) -> str:
    """The text itself when it fits (so `is` tells you nothing was cut), else its head."""
    return text if len(text) <= cap else text[:cap].rstrip() + " …"


def _body(e, defined: dict, cap: int | None = None) -> dict:
    """A record's text as a read shows it: a defined kind's fields (kinds.defined), else its note; each text
    cut at `cap`."""
    if e.kind.split(".", 1)[0] in defined:
        try:
            fields = json.loads(e.content)
        except ValueError:
            fields = None
        if isinstance(fields, dict):
            return {"fields": {k: _clip(v, cap) if cap and isinstance(v, str) else v for k, v in fields.items()}}
    return {"note": _clip(e.content, cap) if cap else e.content}


def _related_item(e, why: str, score: int, defined: dict) -> dict:
    body = _body(e, defined, NOTE_CAP)
    item = {"kind": _noun(e.kind.split(".", 1)[0]), "name": _title(e), **body, "why": why,
            "evidence": _evidence(e.evidence),
            "updated": _iso(e.updated_at), "_kind": e.kind, "_score": score}
    if body.get("note", e.content) is not e.content:
        ns = e.kind.split(".", 1)[0]
        item["more"] = (f"who_is('{_title(e)}')" if ns in ("people", "projects", "assets") else f"find('{_title(e)}')") + " for the full note"
    if e.url:
        item["url"] = e.url
    return item


def _named(title: str, text_l: str, family: frozenset = frozenset()) -> int:
    """How strongly the entity's name appears in the task text, as WHOLE words — 'Al' never
    matches 'all'. 0 = not named. The full title counts 3; each distinct non-family word 1."""
    t = title.lower()
    if len(t) > 2 and re.search(rf"\b{re.escape(t)}\b", text_l):
        return 3
    return sum(1 for w in set(t.split()) if len(w) > 2 and w not in family
               and re.search(rf"\b{re.escape(w)}\b", text_l))


def _noun(ns: str) -> str:
    return gate._NOUN.get(ns, ns)


@_dated
async def get_context(task_id: str, now: int | None = None, budget_chars: int = 8000) -> str:
    """Everything that matters for ONE task, and nothing else: the task; the people,
    projects and preferences that relate to it (by name in the text, or by shared evidence),
    each with a reason and its evidence; the dated events in its window; the last report on
    it; the questions the engine has for the agent (names it cannot place) and for the user
    (open cards). Deterministic. Related is strongest first (named > shared evidence > linked)
    and the budget trims the weakest; events go oldest first; the answer says `truncated`."""
    now = now or now_ms()
    task = await store.task_by_id(task_id)          # open, done or dropped: history stays reachable
    if task is None:
        return json.dumps({"error": f"no task with id {task_id!r}; call tasks() first"})
    text_l = task.text.lower()
    task_refs = {ev.ref for ev in task.evidence}
    related: list[dict] = []
    known_titles: list[str] = []
    entries = [e for e in await store.get_structured() if _can_record(e.kind)]
    defined = await kinds_defined()
    family = frozenset(family_words([_title(e).lower() for e in entries]))
    for e in sorted(entries, key=lambda e: -(e.updated_at or 0)):
        title = _title(e)
        known_titles.append(title.lower())
        refs = {ev.ref for ev in e.evidence}
        strength = _named(title, text_l, family)
        if e.kind == task.project:                      # a fact on the task, stronger than any name
            related.append(_related_item(e, "the task's project", 20, defined))
        elif strength:
            related.append(_related_item(e, "named in the task", 10 + strength, defined))
        elif task.id in refs or (task_refs & refs):
            related.append(_related_item(e, "shares evidence with the task", 5, defined))
    # a family word in the task ("the Crumbly Q1 update") whose family has no member
    # related yet: the family is the context there is, at the weakest strength, not nothing
    have = {r["_kind"] for r in related}
    for w in (w for w in family if re.search(rf"\b{re.escape(w)}\b", text_l)):
        members = [e for e in entries if w in _title(e).lower().split()]
        if members and not any(m.kind in have for m in members):
            for m in members:
                related.append(_related_item(m, f"named in the task (family word '{w}')", 1, defined))
                have.add(m.kind)
    # ONE hop of explicit links from what was found, both directions — never further. The
    # reason is the link's own sentence, in its stored direction, so it reads right either way.
    by_kind = {e.kind: e for e in entries}
    found = {r["_kind"] for r in related}
    for lk in await store.links_of(sorted(found)):
        other = lk["dst"] if lk["src"] in found else lk["src"]
        if other in found or other not in by_kind or lk["src"] not in by_kind:
            continue
        why = link_sentence(_title(by_kind[lk["src"]]), lk["rel"], _title(by_kind[lk["dst"]]))
        related.append(_related_item(by_kind[other], f"linked: {why}", 1, defined))
        found.add(other)
    # strongest first: the record the task names outranks one that shares evidence, which
    # outranks a linked hop; the budget below trims from the END, so the weakest goes first
    related.sort(key=lambda r: -r.pop("_score"))
    for r in related:
        r.pop("_kind", None)
    day = 86_400_000
    if task.deadline:
        lo, hi = task.deadline - 14 * day, task.deadline + 14 * day
    else:
        lo, hi = now - 14 * day, now + day
    names = [r["name"].lower() for r in related]
    words = [w for w in text_l.split() if len(w) > 3]
    # by ref, any age; newest LAST — two reports logged in the same second keep insert order
    reports = list(reversed(await store.events_citing(task.id))) if _can("events") else []
    events = []
    for ev in await store.recent_events(200, now=now) if _can("events") else []:
        s_l = ev.summary.lower()
        if task.id in {x.ref for x in ev.evidence}:
            continue
        if lo <= ev.at <= hi and (any(w in s_l for w in words) or any(n in s_l for n in names)):
            events.append(ev)
    events.sort(key=lambda e: -e.at)
    me = config.section("user").get("name") or ""                 # the user is never a gap
    mine = {w.lower() for w in (me if isinstance(me, list) else str(me).split())}
    gaps = [n for n in _names_in(task.text) if n.lower() not in mine and n.lower() not in family
            and not any(n.lower() in t for t in known_titles)]
    mine = None if principals.allowed(await _principal(), "decide") else _caller()   # else only its own cards
    cards = [c for c in await pending_cards(channel=mine)
             if c.get("task_id") == task.id or text_l in (c["question"] or "").lower()]
    out = {
        "task": {"id": task.id, "text": task.text, "status": task.status, "deadline": _deadline(task.deadline),
                 **_slot(task, now), "owner": owner_label(task.owner), "owner_type": _owner_type(task.owner),
                 **_deps(task, await store.deps_map()),
                 "created": _iso(task.created_at),
                 **({"drop_reason": task.drop_reason} if task.status == "dropped" else {}),
                 "evidence": _evidence(task.evidence)},
        "related": related,
        "events": [{"what": e.summary, "when": _iso(e.at)} for e in events],
        "last_report": {"what": reports[-1].summary, "when": _iso(reports[-1].at)} if reports else None,
        "questions_for_agent": [f"I do not know who or what {n!r} is. Check your own sources "
                                "(Slack profile and recent threads, GitHub, calendar), then tell(..., source=...)"
                                for n in gaps],
        "questions_for_user": cards,
        "note": "nothing here is fetched live; every item cites the evidence it rests on",
    }
    # the budget: drop the oldest events first, then the WEAKEST related items; say so
    while len(json.dumps(out)) > budget_chars and (out["events"] or len(out["related"]) > 3):
        if out["events"]:
            out["events"].pop()
        else:
            out["related"].pop()
        out["truncated"] = True
    if len(json.dumps(out)) > budget_chars:
        out["truncated"] = True
    return json.dumps(out)


def _records_called(everything: list, name: str, kind: str = "") -> list:
    """The records called `name`: in kind `kind` (a noun or a namespace) only, else a person or a project
    first, then an asset, a decision, a preference, a fact or a record of a defined kind."""
    key = slug(name)
    named = lambda e: e.kind.split(".", 1)[-1] == key or _title(e).lower() == name.strip().lower()
    want = next((ns for ns, noun in NOUN.items() if str(kind).strip().lower() in (ns, noun)), None) if kind else None
    if kind:                                                 # an unknown kind holds nothing
        return [e for e in everything if e.kind.split(".", 1)[0] == want and named(e)] if want else []
    hits: list = []
    rest = tuple({e.kind.split(".", 1)[0] for e in everything} - {"people", "projects", "assets", "decisions",
                                                                    "preferences", "facts", "kinds"})
    for group in (("people", "projects"), ("assets",), ("decisions",), ("preferences",), ("facts",), rest):
        hits = hits or [e for e in everything if e.kind.split(".", 1)[0] in group and named(e)]
    return hits


@_dated
async def who_is(name: str, kind: str = "") -> str:
    """One person or project by name (else an asset, a decision, a preference or a fact of that name),
    with its note, evidence and the recent events that mention it — or 'unknown; find out' with what
    to check. `kind` (a noun or a namespace) looks in that kind only."""
    everything = [e for e in await store.get_structured() if _can_record(e.kind)]
    defined = await kinds_defined()                        # also the nouns of the defined kinds, for `kind`
    entities = [e for e in everything if e.kind.split(".", 1)[0] in ("people", "projects")]
    want = next((ns for ns, noun in NOUN.items() if str(kind).strip().lower() in (ns, noun)), None) if kind else None
    if kind and want is None:
        return json.dumps({"error": f"unknown kind {str(kind)[:40]!r}: use {', '.join(sorted(set(NOUN.values()) - {'note'}))}"})
    hits = _records_called(everything, name, kind)
    if not hits:
        parts = {w for w in name.lower().split() if len(w) > 2}
        near = {e.subject if e.subject not in ("", "you") else _title(e): _noun(e.kind.split(".", 1)[0])
                for e in entities if parts & set(_title(e).lower().split())}
        similar = sorted(near)[:5]
        return json.dumps({"name": name, "known": False, "similar": similar,
                           "similar_kinds": {n: near[n] for n in similar},
                           "find_out": ["their Slack profile and your recent threads with them",
                                        "their GitHub profile and recent PRs", "your calendar for meetings"],
                           "then": "tell('<who they are, one or two sentences>', source='<where you looked>')"})
    e = hits[0]
    mentions = [{"what": ev.summary, "when": _iso(ev.at)} for ev in await store.recent_events(200)
                if _can("events") and _title(e).lower() in ev.summary.lower()][:5]
    by_kind = {x.kind: x for x in everything}
    links = []
    for lk in await store.links_of([e.kind]):
        if lk["src"] not in by_kind or lk["dst"] not in by_kind:
            continue
        other = by_kind[lk["dst"] if lk["src"] == e.kind else lk["src"]]
        links.append({"rel": lk["rel"], "name": _title(other), "kind": _noun(other.kind.split(".", 1)[0]),
                      "text": link_sentence(_title(by_kind[lk["src"]]), lk["rel"], _title(by_kind[lk["dst"]]))})
    me = await _viewer()
    log = await store.history("structured", e.kind, HISTORY_CAP)
    owners = await _as_owner(c["principal"] for c in log)
    history = [{"when": _iso(c["at"]), **_who(c["principal"], owners, me),
                "what": "created" if c["op"] == "created" else "updated", "detail": c["note"],
                **({"card_id": c["card"]} if c["card"] and me in (None, c["principal"]) else {}),
                **({"was": _clip(str(was), NOTE_CAP)} if (was := c["diff"].get("content", [None])[0]) is not None
                   and c["op"] == "updated" and me is None else {})}
               for c in log]
    out = {"name": _title(e), "kind": _noun(e.kind.split(".", 1)[0]), "known": True,
           **_body(e, defined), "updated": _iso(e.updated_at),
           "evidence": _evidence(e.evidence, 5),
           "links": links, "mentions": mentions, "history": history}
    if e.url:
        out["url"] = e.url
    return json.dumps(out)


CHANGES_MAX = 200                # changes(): the newest rows; `more` says some were cut
READS_TOP = 10                   # reads(): the entries read most, across every caller

# a card's answer in plain words: yes / no; not_same = No on a "same record?" card (a new card asks to
# save it as new); failed = the user said yes to an action, but nothing could perform it
ANSWER_WORDS = {"approved": "yes", "rejected": "no", "not_same": "not_same", "failed": "failed"}


async def _viewer() -> str | None:
    """Who may see which principal changed what: None = every principal (a caller that may decide);
    else the caller's own id, and every other principal's id and card ids are hidden from it, as in
    events(answers)."""
    p = await _principal()
    return None if principals.allowed(p, "decide") else (p.id if p else "")


async def _as_owner(pids) -> frozenset:
    """The principals among `pids` that act as the owner: the owner, and one with `as-owner` (a phone)."""
    return frozenset({pid for pid in set(pids) if pid and principals.allowed(await principals.resolve(pid), "as-owner")})


def _who(pid: str | None, owners: frozenset, me: str | None) -> dict:
    """{who, by}: the principal a change belongs to, and whether it acts as the owner (`owners`), is an
    agent, or is Ken itself (a stored ''). Both None on a row written before Ken kept who. With `me`
    (a caller that may not decide), any principal but `me` reads as who: None."""
    if pid is None:
        return {"who": None, "by": None}
    if not pid:
        return {"who": "ken", "by": "ken"}
    return {"who": pid if me in (None, pid) else None, "by": "owner" if pid in owners else "agent"}


def _card_about(kind: str) -> tuple[str, str]:
    """(the kind a card is about, the entry it names). A hydrate batch spans kinds: 'batch'."""
    head, _, rest = kind.partition(":")
    if not rest:                                             # a record: people.ruth
        return head.split(".", 1)[0], title_of(kind)
    if head in ("retire", "links", "identity"):              # retire:<kind>, links:<kind>, identity:<kind>:<kind>
        rec = rest.split(":", 1)[0]
        return rec.split(".", 1)[0], title_of(rec)
    if head in ("task", "event"):                            # task:<text>, event:<text>
        return head + "s", rest
    if head == "agent":                                      # agent:<name>: a new caller, not a ledger record
        return "agents", rest
    return {"act": "tasks"}.get(head, "batch"), gate._card_label(kind, None)[0]


def _card_record(kind: str) -> str:
    """The record a card is about: the kind itself (people.ruth), the record a retire:, links: or identity:
    card names (identity:<target>:<own> -> the target), else the namespace (tasks, events, batch)."""
    head, _, rest = kind.partition(":")
    if not rest:
        return kind
    if head in ("retire", "links", "identity"):
        return rest.split(":", 1)[0]
    return _card_about(kind)[0]


DIFF_CAP = 160                   # changes(): `was` and `now`, the gist of a record before and after


def _card_type(a: dict) -> str:
    """A card's type, as the web UI groups them: commitment (a task or an act on one), conflict (a "same
    record?" card, or the judge's conflict), change (retire, links) or fact (a new record, an event, a batch).
    A record card whose yes updated a record becomes a change in changes()."""
    t = a.get("ask_type") or "belief"
    return ("commitment" if t in ("task", "act") else "conflict" if t == "identity" or a.get("origin") == "judge-conflict"
            else "change" if t in ("retire", "links") else "fact")


def _change_row(r: dict) -> dict | None:
    """One row of the changes table as changes() lists it: the entry, its kind, the change in a word and what
    it changed (`field`, `was`, `now`). None for a row it does not list: a commitment's slot, project, text or
    evidence alone, an owner that kept its name (a forgotten person's tasks), and the links a forget took."""
    d, op, rec = r["diff"], r["op"], r["record"]
    base = {"at": r["at"], "pid": r["principal"], "card": r["card"]}
    if r["tbl"] == "structured":
        was, now = d.get("content", [None, None])
        return {"entry": title_of(rec), "kind": rec.split(".", 1)[0], **base,
                "change": {"created": "created", "updated": "updated"}.get(op, "forgotten"),
                **({"was": _clip(str(was), DIFF_CAP)} if was is not None else {}),
                **({"now": _clip(str(now), DIFF_CAP)} if now else {})}
    if r["tbl"] == "links":
        src = json.loads(rec)[0]
        return {"entry": title_of(src), "kind": src.split(".", 1)[0], "change": "linked", **base} if op == "created" else None
    if r["tbl"] == "events":
        return {"entry": r["event"], "kind": "events", "change": "created", **base} if r["event"] is not None else None
    if r["task"] is None:                                    # names nothing Ken still holds
        return None
    about = {"entry": r["task"], "kind": "tasks", "task_id": json.loads(rec)[0] if r["tbl"] == "task_deps" else rec, **base}
    if r["tbl"] == "task_deps":
        return {**about, "change": "linked" if op == "created" else "unlinked"}
    if op == "created":
        return {**about, "change": "created"}
    if "status" in d:
        done = d["status"][1] == "done"
        return {**about, "change": "done" if done else "dropped", "field": "Status", "was": "Open",
                "now": "Done" if done else "Dropped"}
    if "deadline" in d:
        was, now = d["deadline"]
        return {**about, "change": "rescheduled", "field": "Deadline", **({"was": _iso(was)} if was else {}),
                **({"now": _iso(now)} if now else {})}
    if "owner" in d and owner_label(d["owner"][0]) != owner_label(d["owner"][1]):
        return {**about, "change": "assigned"}
    return None


async def changes(since: str = "", now: int | None = None, until: str = "") -> str:
    """What changed in the ledger since `since` (default: the start of today, local) and up to `until`
    (default: now), newest first: each row's entry, kind, change, who (+ by: owner | agent | ken), when,
    the card it went through, and what it changed: `field`, `was` (for a caller that may decide) and `now`. Built from
    the changes table and the card answers. A caller sees only the kinds it may read, and without `decide` only the
    answers to its own cards."""
    now = now or now_ms()
    try:
        lo = local_ms(since) if str(since or "").strip() else _day_start(now)
        hi = local_ms(until) if str(until or "").strip() else now
    except (ValueError, TypeError):
        return json.dumps({"error": "since and until must be local ISO dates or datetimes, not "
                                    f"{str(since)[:40]!r} / {str(until)[:40]!r}"})
    # pid, card: shown at the end, by who may see them
    rows = [row for r in await store.changes_between(lo, hi) if (row := _change_row(r)) is not None]
    me = await _viewer()
    # every answer in the window, uncapped: the counts below cover them all (the list is cut at CHANGES_MAX)
    answers, _ = await store.card_answers(lo, hi, channel=None if me is None else _caller(), limit=None)
    for a in answers:
        ns, entry = _card_about(a["kind"])
        rows.append({"entry": entry, "kind": ns, "change": "answered", "answer": ANSWER_WORDS.get(a["outcome"], a["outcome"]),
                     "at": a["at"], "pid": a.get("decided_by"), "card": a["card_id"], "mine": True, "type": _card_type(a),
                     **({} if me is not None else {"raised_by": principals.id_of_channel(a["channel"])})})
    rows = sorted((r for r in rows if _can(r["kind"]) and r["at"] <= hi), key=lambda r: -r["at"])
    owners = await _as_owner(r["pid"] for r in rows)
    # a yes that applied a write is that write: counted once, as the write (the answer still counts in `answers`)
    wrote = {r["card"] for r in rows if r["change"] != "answered" and r.get("card")}
    once = [r["change"] != "answered" or r["card"] not in wrote for r in rows]
    types = {r["card"]: r["type"] for r in rows if r["change"] == "answered"}
    for r in rows:                                           # a record card whose yes updated the record: a change
        if r["change"] == "updated" and types.get(r.get("card")) == "fact":
            types[r["card"]] = "change"

    def shown(r: dict) -> dict:
        pid, card, mine = r.pop("pid"), r.pop("card", None), r.pop("mine", False)
        if me is not None:
            r.pop("was", None)                               # what a record held before: for a caller that may decide
        if "type" in r:
            r["type"] = types[card]
        # a card id only for a caller that may see it: one that may decide, or the card's own raiser
        return {**r, **_who(pid, owners, me), "at": _iso(r["at"]),
                **({"card_id": card} if card and (me is None or mine or pid == me) else {})}
    listed = [shown(r) for r in rows]
    counted = [r for r, one in zip(listed, once) if one]
    out = {"since": _iso(lo), "changes": listed}
    out["counts"] = {"by_kind": dict(Counter(r["kind"] for r in counted)),
                     "by_hour": dict(Counter(r["at"][:13] for r in counted))}     # "2026-12-01T22": n
    if me is None:                                           # who changed what: for a caller that may decide
        out["counts"]["by_who"] = dict(Counter(r["who"] or "unknown" for r in counted))
        # by_who and answers for each local day ("2026-12-01"), so a page of days needs one read, not one a day
        days: dict = {}

        def day(r: dict) -> dict:
            return days.setdefault(r["at"][:10], {"by_who": {}, "answers": {}})
        for r in counted:
            by = day(r)["by_who"]
            by[r["who"] or "unknown"] = by.get(r["who"] or "unknown", 0) + 1
        answers: dict = {}                                   # the answers to each caller's cards
        by_type: dict = {}                                   # and to each type of card
        for r in listed:
            if r["change"] == "answered":
                raiser = r.get("raised_by") or "unknown"
                for key, group in ((raiser, answers), (types[r["card_id"]], by_type), (raiser, day(r)["answers"])):
                    by = group.setdefault(key, {})
                    by[r["answer"]] = by.get(r["answer"], 0) + 1
        out["counts"]["answers"] = answers
        out["counts"]["answers_by_type"] = by_type
        out["counts"]["by_day"] = days
    out["changes"] = listed[:CHANGES_MAX]
    if len(rows) > CHANGES_MAX:
        out["more"] = True                                   # the counts cover every row, listed or cut here
    return json.dumps(out)


async def reads(since: str = "", now: int | None = None) -> str:
    """Who read Ken since `since` (default: the start of today, local), from the read log: each caller
    (never the owner), how many reads, the entry it asked for most (a name or a commitment) with its
    count, and each name it looked up, keyed as Ken keys a record (slug: "Post-Format" -> post_format).
    Most reads first. `entries`: the entries read most across every caller, each with its kind and key (a
    name, or a commitment's id). An entry counts only for a viewer that may read its kind. For the owner
    (the tool needs `decide`)."""
    now = now or now_ms()
    try:
        lo = local_ms(since) if str(since or "").strip() else _day_start(now)
    except (ValueError, TypeError):
        return json.dumps({"error": f"since must be a local ISO date or datetime, not {str(since)[:40]!r}"})
    async with db.get_db() as c:
        cur = await c.execute("SELECT principal, what, args FROM read_log WHERE at >= ? AND at <= ?", (lo, now))
        rows = await cur.fetchall()
    n: Counter = Counter()
    asked: dict[str, Counter] = {}
    names: dict[str, Counter] = {}
    everything = await store.get_structured()
    await kinds_defined()                                    # the nouns of the defined kinds, for a `kind` asked
    found: dict[tuple, tuple] = {}                           # (name or task id, kind asked) -> (kind, key, text)

    async def entry_of(a: dict) -> tuple | None:
        """(namespace, key, text) of the entry a read asked for: a commitment by id, else a record by name;
        the namespace is "" for a name Ken does not hold."""
        if a.get("task_id") or a.get("task"):
            tid = str(a.get("task_id") or a.get("task"))
            if (tid, "") not in found:
                task = await store.task_by_id(tid)
                found[(tid, "")] = ("tasks", tid, task.text if task else tid)
            return found[(tid, "")]
        if a.get("name"):
            raw = str(a["name"]).strip()
            k = (raw.lower(), str(a.get("kind") or ""))
            if k not in found:
                hit = _records_called(everything, *k)
                found[k] = (hit[0].kind.split(".", 1)[0], _title(hit[0]), _title(hit[0])) if hit else ("", raw, raw)
            return found[k]
        return None

    for r in rows:
        n[r["principal"]] += 1
        try:
            a = json.loads(r["args"] or "{}")
        except ValueError:                                   # cut at 500 characters
            continue
        # an entry counts for a viewer that may read its kind: a record's text, or a commitment's, never leaks
        # to a caller with `decide` and only some read rights (a name Ken does not hold: plain `read` only)
        if (e := await entry_of(a)) and _can(e[0]):
            asked.setdefault(r["principal"], Counter())[e] += 1
            if a.get("name"):
                names.setdefault(r["principal"], Counter())[slug(str(a["name"]))] += 1
    out = []
    for pid, count in n.most_common():
        row: dict = {"who": pid, "reads": count}
        if pid in asked:
            (_, _, text), times = asked[pid].most_common(1)[0]
            row["top"] = {"entry": text, "count": times}
        if pid in names:
            row["named"] = dict(names[pid])
        out.append(row)
    every = sum(asked.values(), Counter())
    top = [{"entry": text, "kind": ns or None, "key": key, "count": c} for (ns, key, text), c in every.most_common(READS_TOP)]
    return json.dumps({"since": _iso(lo), "agents": out, "entries": top})


WORLD_NOTE = 240                 # a list row carries the gist; who_is(name) has the whole note
WORLD_TASKS = 5                  # task texts per entity; `open` and `late` count them all
WORLD_KIND_ROWS = 50             # ponytail: the newest records of a defined kind in world(); find or who_is for older ones


@_dated
async def world(now: int | None = None, budget_chars: int = 60_000) -> str:
    """What Ken knows, in one read: every project, person and asset with its links, the user's
    standing preferences, and for each project and person its
    open tasks: the tasks ON a project (then, for a task on no project, the ones that name it),
    and the tasks that name a person; and each kind an agent defined (define_kind) with its newest records.
    Straight from the store: no model, no engine. The list a surface
    draws from; who_is(name) has one entity's full note, evidence and mentions."""
    now = now or now_ms()
    everything = [e for e in await store.get_structured() if _can_record(e.kind)]
    defined = await kinds_defined()
    by_kind = {e.kind: e for e in everything}
    ns_of = lambda kind: kind.split(".", 1)[0]
    ents = [e for e in everything if ns_of(e.kind) in ("projects", "people", "assets")]
    last, me = await store.last_who("structured"), await _viewer()
    owners = await _as_owner(last.values())
    of: dict[str, list[dict]] = {}
    for lk in await store.all_links():
        if lk["src"] in by_kind and lk["dst"] in by_kind:
            of.setdefault(lk["src"], []).append(lk)
            of.setdefault(lk["dst"], []).append(lk)
    open_now = await store.open_tasks() if _can("tasks") else []
    deps = await store.deps_map()
    late_ids = {t.id for t in _lanes(open_now, now)["overdue"]}   # the same rule as tasks(): a date-only task is due all day
    # a task text, once: punctuation as spaces (so 'Node.js' meets the title 'node js'), and its names
    seen = [(t, re.sub(r"[\W_]+", " ", t.text.lower()), {n.lower() for n in _names_in(t.text)}) for t in open_now]
    family = frozenset(family_words([_title(e).lower() for e in ents if ns_of(e.kind) == "projects"]))

    def tasks_of(e) -> list:
        title = _title(e).lower()
        if ns_of(e.kind) == "projects":
            # the project ON the task is a fact. The name match (the full title, or two distinct
            # words of it, one when it has only one) fills in only for a task with no project.
            skip = family | _GLUE
            n = len({w for w in title.split() if len(w) > 2 and w not in skip})
            hit = [t for t, low, _ in seen if t.project == e.kind
                   or (not t.project and n and _named(title, low, skip) >= min(2, n))]
        else:
            # a person: the full name, or one name word written as a NAME in the task (capitalised,
            # not the first word) — 'rent a van' is not Ruth van Dalen's
            words = {w for w in title.split() if len(w) > 2 and w not in _GLUE}
            whole = re.compile(rf"\b{re.escape(title)}\b") if len(title) > 2 else None
            hit = [t for t, low, names in seen if (whole and whole.search(low)) or words & names]
        return sorted(hit, key=lambda t: (t.id not in late_ids, t.deadline is None, t.deadline or 0))

    def row(e) -> dict:
        # who/by: the principal of the record's last change, hidden as in changes() from a caller that may not decide
        out = {"id": e.kind, "name": _title(e), **_body(e, defined, WORLD_NOTE), "updated": _iso(e.updated_at),
               **_who(last.get(e.kind), owners, me)}
        if e.url:
            out["url"] = e.url
        return out

    def ruling(e) -> dict:
        """A decision or a rule: what it affects (the records it names with `affects`), and a decision's owner."""
        out_to = [by_kind[lk["dst"]] for lk in of.get(e.kind, []) if lk["src"] == e.kind and lk["rel"] == "affects"]
        owner = [_title(by_kind[lk["src"]]) for lk in of.get(e.kind, []) if lk["dst"] == e.kind and lk["rel"] == "owner"]
        return {**row(e), "affects": sorted(({"name": _title(o), "kind": _noun(ns_of(o.kind))} for o in out_to),
                                            key=lambda x: (x["kind"], x["name"])),
                **({"owner": owner[0]} if owner else {})}

    def linked(e) -> dict[str, list[dict]]:
        out: dict[str, list[dict]] = {"people": [], "projects": [], "assets": []}
        for lk in of.get(e.kind, []):
            other = by_kind[lk["dst"] if lk["src"] == e.kind else lk["src"]]
            if other.kind == e.kind or ns_of(other.kind) not in out:
                continue
            item = {"name": _title(other), "rel": lk["rel"],
                    "text": link_sentence(_title(by_kind[lk["src"]]), lk["rel"], _title(by_kind[lk["dst"]]))}
            if other.url:
                item["url"] = other.url
            out[ns_of(other.kind)].append(item)
        return {ns: sorted(items, key=lambda x: (x["name"], x["rel"])) for ns, items in out.items()}

    def with_tasks(e) -> dict:
        ts = tasks_of(e)
        return {**row(e), "open": len(ts), "late": sum(1 for t in ts if t.id in late_ids),
                "tasks": [_task_row(t, now, deps, late=t.id in late_ids) for t in ts[:WORLD_TASKS]], **linked(e)}

    busy = lambda r: (-r["late"], -r["open"], r["name"])
    counts = Counter(ns_of(e.kind) for e in everything)
    out = {"projects": sorted((with_tasks(e) for e in ents if ns_of(e.kind) == "projects"), key=busy),
           "people": sorted((with_tasks(e) for e in ents if ns_of(e.kind) == "people"), key=busy),
           "assets": sorted(({**row(e), **linked(e)} for e in ents if ns_of(e.kind) == "assets"), key=lambda r: r["name"]),
           # standing rules the user stated (hours, style, tools): small, and an agent planning the
           # day must check against them, so the budget below never cuts them
           "preferences": sorted((ruling(e) for e in everything if ns_of(e.kind) == "preferences"), key=lambda r: r["name"]),
           # what the owner decided (note = what and why): small, and never cut either
           "decisions": sorted((ruling(e) for e in everything if ns_of(e.kind) == "decisions"), key=lambda r: r["name"]),
           # each defined kind the caller may read: its definition and its newest records (`counts` has them all)
           "kinds": [{"kind": ns, "one": d.get("one"), "description": d.get("description"), "fields": d["fields"],
                      "rows": sorted((row(e) for e in everything if ns_of(e.kind) == ns),
                                     key=lambda r: r["updated"] or "", reverse=True)[:WORLD_KIND_ROWS]}
                     for ns, d in sorted(defined.items()) if _can(ns)],
           "counts": {ns: counts.get(ns, 0) for ns in ("people", "projects", "assets", "facts", "preferences", "decisions",
                                                       *(k for k in defined if _can(k)))},
           "truncated": False,
           "hint": "who_is(name) has one entity's full note, evidence and mentions"}
    # over budget: the quiet rows (no open task, a defined kind's rows) lose their notes or fields first, then
    # every row its task texts
    quiet = ([r for ns in ("projects", "people") for r in out[ns] if not r["open"]] + out["assets"]
             + [r for k in out["kinds"] for r in k["rows"]])
    for cut in (lambda: [(r.pop("note", None), r.pop("fields", None)) for r in quiet],
                lambda: [r.pop("tasks", None) for ns in ("projects", "people") for r in out[ns]]):
        if len(json.dumps(out)) <= budget_chars:
            break
        cut()
        out["truncated"] = True
    return json.dumps(out)




FIND_HINT = "nothing matched these words; tasks() and world() show everything Ken holds"
FIND_NOTE = ("beliefs and open tasks are the current state; events are dated history, newest first — "
             "when an event and a belief disagree, the belief is current")
FIND_ASKED = "asked: earlier Ask chats, what was said then; the beliefs and tasks are the current state"
FIND_TURNS = 10                  # find: the earlier Ask turns it lists


def _score(q: str, words: list[str], *texts: str) -> int:
    """How many of the words the texts hold, and all of them again when they hold the exact phrase `q`."""
    t = " ".join(norm(x or "") for x in texts)
    return sum(w in t for w in words) + (len(words) if q in t else 0)


async def _find_words(q: str, words: list[str]) -> tuple[list, list, list]:
    """find without the search index (an SQLite with no FTS5): each row that holds at least one of the words, ranked
    by how many it holds, the exact phrase first. Reads every record."""
    score = functools.partial(_score, q, words)
    tasks, events = {}, {}
    for w in words:                                    # the store matches one substring at a time
        for t in await store.find_tasks(w, include_done=True, limit=200) if _can("tasks") else []:
            tasks[t.id] = t
        for e in await store.find_events(w, limit=200) if _can("events") else []:
            events[e.id] = e
    ranked_t = sorted(tasks.values(), key=lambda t: -score(t.text, t.project or ""))[:20]
    ranked_e = sorted(events.values(), key=lambda e: -score(e.summary))[:20]
    beliefs = [(score(_title(e), e.content), e) for e in await store.get_structured() if _can_record(e.kind)]
    return ranked_t, ranked_e, [e for n, e in sorted((x for x in beliefs if x[0]), key=lambda x: -x[0])][:20]


@_dated
async def find(query: str, now: int | None = None) -> str:
    """Search across tasks (open and done), events, people, projects, preferences by WORDS, with the
    search index (db.SEARCHED): a hit holds at least one of the query's words (stemmed, or a word it
    starts); the exact phrase ranks first, then bm25, where a rare word weighs more. 'kitchen budget'
    finds the project whose note states the budget. A request from the owner (their token, the web UI,
    Ask, stdio) also gets `asked`: earlier Ask turns, up to `now`."""
    q = norm(str(query))
    words = find_words(query)
    if not q or not words:
        return json.dumps({"tasks": [], "events": [], "beliefs": [], "hint": FIND_HINT})
    turns = []
    if db.fts5():
        # the owner's request, never Ken's own callers (the Dreamer, whose model may be another provider's)
        owner = (p := _PRINCIPAL.get()) is not None and p.id == principals.OWNER_ID
        hits = await store.search(query, tasks=_can("tasks"), events=_can("events"), kinds=_READABLE.get(),
                                  turns=owner, bm25=owner, limit=20 if owner else 200, now=now)
        ranked_t, ranked_e, ranked_b = hits["tasks"], hits["events"], hits["structured"]
        turns = hits["chat_turns"][:FIND_TURNS]
        if not owner:              # bm25 counts rows this caller cannot see: rank by the words each hit holds
            score = functools.partial(_score, q, words)
            ranked_t = sorted(ranked_t, key=lambda t: -score(t.text, t.project or ""))[:20]
            ranked_e = sorted(ranked_e, key=lambda e: -score(e.summary))[:20]
            ranked_b = sorted(ranked_b, key=lambda e: -score(_title(e), e.content))[:20]
    else:
        ranked_t, ranked_e, ranked_b = await _find_words(q, words)
    deps = await store.deps_map()
    ts = [_task_row(t, None, deps, status=t.status, **({"drop_reason": t.drop_reason} if t.status == "dropped" else {}))
          for t in ranked_t]
    es = [{"what": e.summary, "when": _iso(e.at)} for e in sorted(ranked_e, key=lambda e: -(e.at or 0))]
    defined = await kinds_defined()
    bs = [{"kind": e.kind, "name": _title(e), **_body(e, defined), "updated": _iso(e.updated_at)} for e in ranked_b]
    asked = [{"question": r["text"], "answer": _clip(r["reply"] or "", NOTE_CAP), "when": _iso(r["at"])} for r in turns]
    note = "; ".join([FIND_NOTE] * bool(es) + [FIND_ASKED] * bool(asked))
    # what is true NOW first; events are dated history, newest first: an older event's value
    # may since have changed, and the reader must not quote it as current
    return json.dumps({"beliefs": bs, "tasks": ts, "events": es, **({"asked": asked} if asked else {}),
                       **({"note": note} if note else {}), **({} if ts or es or bs or asked else {"hint": FIND_HINT})})


EVENTS_DAYS = 30


async def events(since: str = "", until: str = "", now: int | None = None, answers: bool = False) -> str:
    """Live events (not past their `until`) whose time falls in [since, until], newest first.
    Local ISO dates or datetimes; a date-only `until` means the end of that day. Defaults: the
    last EVENTS_DAYS days up to now. `answers`: also the user's answers to cards in the window
    (the always-on agent's resume step: what did the user decide since my last run?). An agent
    token sees only the cards its own calls raised; the user's token sees all, with `raised_by`."""
    now = now or now_ms()
    day = 86_400_000
    try:
        lo = local_ms(since) if str(since or "").strip() else now - EVENTS_DAYS * day
        hi = now
        if str(until or "").strip():
            hi = local_ms(until) + (day - 1 if len(str(until).strip()) == 10 else 0)
    except (ValueError, TypeError):
        return json.dumps({"error": "since and until must be local ISO dates or datetimes like 2026-03-11"})
    out = {"events": [{"what": e.summary, "when": _iso(e.at), **({"until": _iso(e.until)} if e.until else {})}
                      for e in await store.events_between(lo, hi, now=now)],
           "since": _iso(lo), "until": _iso(hi)}
    if answers:
        mine = await _mine()
        rows, more = await store.card_answers(lo, hi, channel=mine)
        out["answers"] = [_answered(a, mine) for a in rows]
        if more:
            out["more"] = True        # newest first, so the OLDEST were cut: ask again with until = the oldest `when`
    return json.dumps(out)


CARDS_DAYS = 30                  # cards(status=answered): the default window, as events()
CARDS_MAX = 200                  # cards(status=answered): the newest answers; `next` pages to older ones
_CURSOR = re.compile(r"(\d{1,18})-(\d{1,18})")      # cards(before=): `next`, the (at, seq) of a page's last answer
CARD_CHANGES_MAX = 50            # card(): the changes one answer made; `more` says some were cut
_CARD_ID = re.compile(r"[0-9a-f]{8,64}")   # a card id as Ken makes it (new_id)


def _answered(a: dict, mine: str | None) -> dict:
    """One answered card (store.card_answers), as events(answers) shows it."""
    return {"card_id": a["card_id"], "about": a["kind"], "type": a["ask_type"] or "belief",
            "answer": ANSWER_WORDS.get(a["outcome"], a["outcome"]), "when": _iso(a["at"]),
            **{k: a[k] for k in ("kept", "dropped", "held") if k in a},
            **({} if mine else {"raised_by": a["channel"] or "unknown"})}


def _closed(a: dict, mine: str | None) -> dict:
    """One answered card as the card tools show it: the same keys as an open card where Ken keeps them.
    `raised_by` = the proposing author and `who` = the principal whose write raised it, as on an open card."""
    return {**_answered(a, mine), "status": "answered", "raised_by": a.get("author"),
            "who": principals.id_of_channel(a["channel"]) or "ken", **({"title": a["title"]} if "title" in a else {})}


async def _mine() -> str | None:
    """The cards this caller sees: None = every card (a caller that may decide); else its own channel."""
    return None if principals.allowed(await _principal(), "decide") else _caller()


def _readable_card(kind: str) -> bool:
    """A card shows only to a caller that may read the kind it is about, as a row in changes(). An agent card holds
    only its proposal: it shows to whoever sees it (the owner, and the caller that raised it)."""
    return kind.startswith("agent:") or _can(_card_about(kind)[0])


async def cards(status: str = "open", since: str = "", until: str = "", before: str = "",
                now: int | None = None) -> str:
    """The cards: the open ones, oldest first (as pending()), then the ones answered in [since, until] (default:
    the last CARDS_DAYS days up to now), newest first. Each has `status`: open | answered. An agent token sees
    only the cards its own writes raised, and every caller only the kinds it may read. When older answers were
    cut, `next` is the `before` of the next page: it starts after the last answer listed."""
    now = now or now_ms()
    status = str(status or "open").strip().lower()
    if status not in ("open", "answered", "all"):
        return json.dumps({"error": f"status must be open, answered or all, not {status[:20]!r}"})
    try:
        lo = local_ms(since) if str(since or "").strip() else now - CARDS_DAYS * 86_400_000
        hi = min(_as_of_ms(str(until).strip()), now) if str(until or "").strip() else now
    except (ValueError, TypeError):
        return json.dumps({"error": "since and until must be local ISO dates or datetimes, not "
                                    f"{str(since)[:40]!r} / {str(until)[:40]!r}"})
    cursor = _CURSOR.fullmatch(str(before or "").strip())
    if str(before or "").strip() and cursor is None:
        return json.dumps({"error": f"before must be a `next` that cards() returned, not {str(before)[:40]!r}"})
    mine, out = await _mine(), {"cards": []}
    if status != "answered":
        out["cards"] += [{**c, "status": "open"} for c in await pending_cards(channel=mine) if _readable_card(c["kind"])]
    if status != "open":
        rows, more = await store.card_answers(lo, hi, channel=mine, limit=CARDS_MAX,
                                              before=cursor and (int(cursor[1]), int(cursor[2])))
        out["cards"] += [_closed(a, mine) for a in rows if _readable_card(a["kind"])]
        if more:                                         # newest first, so the OLDEST were cut
            out["next"] = f"{rows[-1]['at']}-{rows[-1]['seq']}"
    return json.dumps(out)


async def card(card_id: str) -> str:
    """One card: an open one as pending() shows it; an answered one with its answer, the changes its answer made
    (as changes() lists them; the first CARD_CHANGES_MAX), the evidence they kept and its title (answers since the
    card API). Its question is not kept once it is answered: a forget must be able to take a record's words away.
    An agent token sees only the cards its own writes raised, and every caller only the kinds it may read."""
    if not _CARD_ID.fullmatch(str(card_id or "")):
        return json.dumps({"error": f"card_id must be a card's id, as cards() lists it, not {str(card_id)[:40]!r}"})
    mine = await _mine()
    if found := next((c for c in await pending_cards(channel=mine) if c["card_id"] == card_id), None):
        return json.dumps({**found, "status": "open"} if _readable_card(found["kind"]) else
                          {"card_id": card_id, "outcome": "no_such_card"})
    rows, _ = await store.card_answers(0, now_ms(), channel=mine, card=card_id, limit=1)
    if not rows or not _readable_card(rows[0]["kind"]):
        return json.dumps({"card_id": card_id, "outcome": "no_such_card"})
    made, evidence = [], None
    for r in await store.changes_between(0, now_ms(), card=card_id):
        if (row := _change_row(r)) is not None and _can(row["kind"]):
            evidence = evidence or _evidence(store.evidence_load(r["evidence"]))   # a forget blanks it
            del row["pid"], row["card"]
            if mine is not None:
                row.pop("was", None)                         # what a record held before: for a caller that may decide
            made.append({**row, "at": _iso(row["at"])})
    out = {**_closed(rows[0], mine), "evidence": evidence or [], "changes": made[:CARD_CHANGES_MAX]}
    if len(made) > CARD_CHANGES_MAX:
        out["more"] = True
    return json.dumps(out)


async def answer(card_id: str, approved: bool, edited: str = "", timeout: float = 30.0) -> str:
    """decide(), then `card`: the card as it stands, when this caller may read it. Answered: status answered,
    with the changes it made. Still open (the answer was refused, e.g. secret_blocked): as before. Replaced
    (restaled: the value changed under it, reasked: not the same record): the old card is closed and the fresh
    one's id is in `cards`; restaled keeps no answer, so it has no `card`."""
    out = json.loads(await decide(card_id, approved, edited, timeout=timeout))
    if out["outcome"] not in ("forbidden", "no_such_card", "queued") and "status" in (c := json.loads(await card(card_id))):
        out["card"] = c
    return json.dumps(out)


async def inbox_chat(item_id: str, text: str, timeout: float = 150.0) -> str:
    """One user turn on an Inbox item, answered by the Dreamer in the engine (it holds the model and the
    write path). The thread lives on the item, so every client shows the same talk."""
    from . import dream
    if not principals.allowed(await _principal(), "inbox"):
        return json.dumps({"outcome": "forbidden", "text": "the Inbox is the owner's: this token cannot talk in it"})
    item = await dream.get(item_id)
    if item is None or item["status"] != "open":
        return json.dumps({"outcome": "no_item", "text": f"no open item {item_id!r} in the Inbox"})
    body = await _post(ActionKind.TOOL, json.dumps({"tool": "inbox_chat", "args": {"item_id": item_id, "text": text}}),
                       meta={"source": "Dreamer Inbox", "provenance": "user"}, timeout=timeout)
    # this turn's own actions and cards come in the engine's answer to THIS action, never from the thread
    return json.dumps({"reply": body.get("text"), "outcome": body.get("outcome"), "actions": body.get("actions") or [],
                       "cards": body.get("cards") or [], "item": await dream.get(item_id),
                       **({"secret": body["secret"]} if "secret" in body else {})}, ensure_ascii=False)


_RECORD_CARDS = ("SELECT ask_id, evidence FROM pending WHERE kind=?1 OR kind LIKE '%:' || ?1 "
                 "OR kind LIKE 'identity:' || ?1 || ':%'")


async def _record_cards(kind: str) -> tuple[list[str], list[str]]:
    """The open cards on one record, in any conversation: (the Dreamer's own Apply left them, everyone else's)."""
    async with db.get_db() as c:
        rows = await (await c.execute(_RECORD_CARDS, (kind,))).fetchall()
    mine = [r["ask_id"] for r in rows if any(e.source == "Dreamer" for e in store.evidence_load(r["evidence"]))]
    return mine, [r["ask_id"] for r in rows if r["ask_id"] not in mine]


async def inbox_apply(item_id: str, add: str | None = None) -> str:
    """Apply one proposed Inbox fix as the user's own instruction: remember() the note as it is NOW
    plus each added sentence it still lacks, with the fix's links, then approve the card(s) that
    write raised (the tap was the consent). Refused while someone else's card on the record is open
    (a second card on a record would replace the first). A card an earlier Apply left behind (Ken
    was busy) is approved, not a block. Success is read back from the record, never assumed.
    `add`: the user's own version of the sentences, in place of the proposed ones (at most 1000
    characters; empty is refused: a fix the user does not want is closed with inbox_close). It is stored
    on the item first, even when the Apply is then blocked, so the item shows what was applied and a
    retry applies the same words. A card an earlier Apply left behind holds the OLD words: it is declined,
    and the new words are written. The fix's links stay (to drop one, skip the fix)."""
    from . import dream
    if not principals.allowed(await _principal(), "inbox"):
        return json.dumps({"outcome": "forbidden", "text": "the Inbox is the owner's: this token cannot apply a fix"})
    item = await dream.get(item_id)
    if item is None or item["kind"] != "tidy" or item["status"] != "open":
        return json.dumps({"outcome": "no_item", "text": f"no open fix {item_id!r} in the Inbox"})
    rec, kind = item["record"], item["record"]["id"]
    mine, theirs = await _record_cards(kind)
    if add is not None:                                 # the user's words replace the proposal, before any write
        edited = " ".join(str(add).split())
        if not edited:
            return json.dumps({"outcome": "error", "text": "add is empty: to drop this fix, close it with inbox_close"})
        if len(edited) > 1000:
            return json.dumps({"outcome": "error", "text": "add is too long: keep a fix under 1000 characters"})
        if found := filters.secret(edited):             # stored on the item below, so checked here, not in _post
            return json.dumps(_blocked(found))
        item = await dream.set_fix(item_id, edited) or item
        for card_id in mine:                            # an earlier Apply's card holds the old words
            await decide(card_id, False)
        mine = []
    if theirs:
        await gate.release(theirs)                      # a card held for its agent's answer: the owner's now, to clear
        return json.dumps({"outcome": "blocked", "text": f"a card about {rec['name']} waits in Ken wants to check: "
                                                         "answer it first, then apply this fix"
                                                         + (". Your wording is kept for then." if add is not None else "")})
    ns = kind.split(".", 1)[0]
    now = next((e for e in await store.get_structured(ns + ".") if e.kind == kind), None)
    if now is None:
        await dream.close(item_id, "the record is gone")
        return json.dumps({"outcome": "no_record", "text": f"{rec['name']} is no longer in Ken, so the fix was closed"})
    adds = item.get("adds") or ([item["add"]] if item.get("add") else [])
    missing = [x for x in adds if norm(x) not in norm(now.content)]
    cards = mine
    if not mine:
        args = {"kind": rec["kind"], "name": kind.split(".", 1)[1], "note": " ".join([now.content.rstrip(), *missing])}
        if item.get("links"):
            args["links"] = item["links"]
        ref = f"dreamer:{item.get('night', '')} " + json.dumps(item.get("sources") or [], ensure_ascii=False)
        out = json.loads(await typed("remember", args, source="Dreamer", provenance="user", ref=ref[:2000], own=True))
        if out.get("outcome") == "queued":
            return json.dumps({"outcome": "queued", "text": "Ken is busy. Press Apply again in a minute."})
        if out.get("outcome") == "secret_blocked":     # the note as it is now holds a secret
            return json.dumps(out)
        cards = out.get("cards") or []
    for card_id in cards:                                 # the tap was the consent
        await decide(card_id, True)
    # read back: every added sentence is in the note and every link exists, or it was not saved
    after = next((e for e in await store.get_structured(ns + ".") if e.kind == kind), None)
    linked = {(lk["src"], lk["dst"]) for lk in await store.links_of([kind])}
    ns_of = {"person": "people", "project": "projects", "asset": "assets"}
    want = [f"{ns_of.get(str(lk.get('kind')).lower())}.{slug(str(lk.get('name') or ''))}" for lk in item.get("links") or []]
    ok = (after is not None and all(norm(x) in norm(after.content) for x in adds)
          and all((kind, w) in linked or (w, kind) in linked for w in want))
    left, _ = await _record_cards(kind)
    if ok:
        await dream.close(item_id, "applied")
        return json.dumps({"outcome": "applied", "text": f"Saved to {rec['name']}."})
    return json.dumps({"outcome": "not_saved", "text": f"{rec['name']} did not change"
                       + (": a card from this fix still waits in Ken wants to check" if left else "")})


async def decide(card_id: str, approved: bool, edited: str = "", timeout: float = 30.0) -> str:
    """Answer one open card on the USER's behalf: the one tap every client makes, anchored to
    the card so the refusal enters the reconciler's history. The outcome is the engine's own word
    (applied / rejected / restaled: a fresh card replaced it / no_pending), never inferred
    from a row disappearing. An agent token cannot decide: consent is the user's."""
    if not principals.allowed(await _principal(), "decide"):
        return json.dumps({"card_id": card_id, "outcome": "forbidden",
                           "text": "this token cannot answer a card; relay it to the owner's own client"})
    if await gate.open_ask(card_id) is None:
        return json.dumps({"card_id": card_id, "outcome": "no_such_card"})
    token = f"{'approve' if approved else 'reject'}:{card_id}"
    body = await _post(ActionKind.ACTION_RESPONSE, (edited or "").strip(), token=token, anchor=card_id,
                       timeout=timeout, meta={"app": True} if _APP.get() else None)
    out = body.get("outcome", "queued")
    res = {"card_id": card_id, "outcome": out, "edited": bool(edited), "cards": body.get("cards") or []}
    if out == "restaled":
        res["text"] = "the value changed under the card; a fresh card was raised — call pending()"
    elif out == "reasked":
        res["text"] = "not the same one — a fresh card asks to save it as new; call pending() and relay it"
    elif out == "app_only":
        res["text"] = APP_ONLY
    elif out == "queued":
        res["text"] = body.get("text") or QUEUED
    elif out == "secret_blocked":
        res.update(text=body["text"], secret=body["secret"])
    return json.dumps(res)


TOOL_NAMES = frozenset({"tasks", "get_context", "who_is", "find", "add_task", "complete_task", "discard_task",
                        "reschedule_task", "log_event", "remember", "forget", "tell", "pending", "decide",
                        "hydrate", "world", "schedule_task", "assign_task", "link_tasks", "events", "chat_history",
                        "inbox", "inbox_close", "inbox_apply", "inbox_chat", "changes", "reads", "cards", "card",
                        "answer", "define_kind", "propose_agent", "claim_agent", "clarify"})

# The right each tool and each plain-HTTP route needs (principals.RIGHTS). `allowed()` checks it on
# every call; a tool or route missing here fails at build time and in the table test.
# `read:any` / `propose:any` = at least one kind: the rows (reads) or the capture (writes, in the engine)
# are then checked kind by kind. Plain `read` = every kind: a view that mixes kinds or holds Ken's text.
REQUIRES = {
    **{t: "read:tasks" for t in ("tasks", "get_context")},
    "events": "read:events",
    **{t: "read:any" for t in ("who_is", "find", "world", "pending", "changes", "cards", "card")},
    **{t: "read" for t in ("chat_history", "inbox", "hydrate")},
    **{t: "propose:tasks" for t in ("add_task", "complete_task", "discard_task", "reschedule_task", "schedule_task",
                                    "assign_task", "link_tasks")},
    "log_event": "propose:events",
    **{t: "propose:any" for t in ("remember", "forget", "tell", "clarify")},
    "define_kind": "propose",                           # a new namespace: only a caller that may propose every kind
    # a new agent: any caller that proposes; it may give only the rights it holds (principals.lacking), and only
    # the caller that proposed it takes its token
    **{t: "propose:any" for t in ("propose_agent", "claim_agent")},
    **{t: "decide" for t in ("decide", "answer")},
    "reads": "decide",                                  # who read what: the owner's view, as who changed what
    **{t: "inbox" for t in ("inbox_chat", "inbox_apply", "inbox_close")},
}
ROUTE_REQUIRES = {"POST /": "propose:any", "GET /today": "read:tasks", "GET /pending": "read:any"}
# the routes only the owner principal may call (http_app's not_owner); every HTTP route is here or above
OWNER_ROUTES = frozenset({"GET /tokens", "POST /tokens", "PATCH /tokens/{name}", "DELETE /tokens/{name}",
                          "POST /secret-check", "PUT /kinds/{plural}",
                          "POST /turns", "GET /turns", "GET /turns/{turn_id}", "POST /turns/{turn_id}/stop",
                          "POST /turns/{turn_id}/thumb", "GET /threads"})
FORBIDDEN = "forbidden: this token has no `{}` right"
_AS_OF = (" `as_of` (a token that may decide): a local ISO date or datetime (a date alone: the end of that day); "
          "the answer as the ledger stood then, with times relative to then. A forgotten record never comes back. "
          "Cards are not ledger records: open_questions and questions_for_user are the cards open now.")
# the web UI's routes (http_app), open to anyone: they hold no data. A GET of a path no route has also
# gets the UI's files (the router's default); /login takes `http.token` once and sets a session cookie.
PUBLIC_ROUTES = frozenset({"GET /", "GET /login", "POST /login", "POST /logout"})
SESSION_COOKIE = "ken_session"
SESSION_DAYS = 7
NO_LOGIN = "Set http.token in ~/.ken/config.yaml to use the web UI."


_AT = "`at` = when this change HAPPENED (local ISO date or datetime), for a late report; a change older than the commitment's last change is refused as `stale` and nothing changes. Empty = now."


def _version() -> str:
    try:
        return importlib.metadata.version("ken-engine")
    except importlib.metadata.PackageNotFoundError:   # a bare checkout, not installed
        return __version__


# What an app shows for each tool, and what the tool does to the user's data. An app asks before a write and
# warns before a removal, and the app directories require these labels on every tool.
#   read   = changes nothing            write = adds or changes a record (the judge may raise a card first)
#   remove = takes something away: a saved belief, or a task off the open list
TOOL_LABELS = {
    "tasks": ("List tasks", "read"), "events": ("List events", "read"), "get_context": ("Get the context of a task", "read"),
    "who_is": ("Look up a record", "read"), "world": ("Show everything Ken knows", "read"), "find": ("Search Ken", "read"),
    "chat_history": ("Read a chat thread with Ken", "read"), "pending": ("List questions for the user", "read"),
    "inbox": ("List the Inbox", "read"), "changes": ("List what changed", "read"), "reads": ("List who read Ken", "read"),
    "add_task": ("Add a task", "write"), "complete_task": ("Mark a task done", "write"),
    "reschedule_task": ("Move a task's deadline", "write"), "assign_task": ("Give a task an owner", "write"),
    "link_tasks": ("Make a task wait on another", "write"), "schedule_task": ("Plan a time for a task", "write"),
    "log_event": ("Log what happened", "write"), "remember": ("Save a person, project, fact, preference or decision", "write"),
    "tell": ("Tell Ken what happened", "write"), "hydrate": ("Set up the world", "write"),
    "inbox_chat": ("Answer an Inbox item in words", "write"), "inbox_apply": ("Apply a fix from the Inbox", "write"),
    "inbox_close": ("Close an Inbox item", "write"), "decide": ("Answer a question for the user", "write"),
    "cards": ("List cards", "read"), "card": ("Show a card", "read"), "answer": ("Answer a card", "write"),
    "discard_task": ("Drop a task", "remove"), "forget": ("Forget a saved belief", "remove"),
    "define_kind": ("Propose a record kind", "write"), "clarify": ("Answer Ken's question about your write", "write"),
    "propose_agent": ("Propose a new agent", "write"), "claim_agent": ("Take a new agent's token", "write"),
}
ICONS = (("https://kenninglabs.com/icon-192.png", "image/png", "192x192"), ("https://kenninglabs.com/icon-512.png", "image/png", "512x512"),
         ("https://kenninglabs.com/favicon.svg", "image/svg+xml", "any"))


def build_server():
    from mcp.server.mcpserver import MCPServer  # optional dep: pip install 'ken-engine[mcp]'
    from mcp.types import Icon, ToolAnnotations
    srv = MCPServer(
        "ken", version=_version(), website_url="https://kenninglabs.com",
        icons=[Icon(src=src, mime_type=kind, sizes=[size]) for src, kind, size in ICONS],
        instructions=("Ken is the user's context engine: their tasks, people, projects, preferences "
                      "and what happened, kept current. Before you work on a task for the user, call "
                      "tasks() then get_context(task_id) and start from it — never ask the user to "
                      "retype context. When you finish or learn something, report it with "
                      "tell(text, source, task_id) or the typed writes. Every write returns the true "
                      "outcome and the ids of the cards it raised: relay each card's question to the "
                      "user in your own chat and answer it with decide(card_id, approved). When it also has "
                      "`questions`, they are for you: answer each with clarify(card_id, answer) first. Never claim "
                      "something was saved unless the outcome says so. A text that holds a secret (an "
                      "API key, a password, a card number) is refused as secret_blocked: remove the "
                      "secret, then send again. A note on a person, a project or an asset says what the "
                      "thing is, why it matters and where to look (a link). It never tells how the thing is "
                      "today (a count, a version, a list of contents, progress, a 'not yet' state): what a "
                      f"reader can look up at the link stays out of Ken. Such a note is refused as {VOLATILE}: "
                      "send it again with only what stays true, or send the facts with tell(). "
                      "On a fresh world, or when the "
                      "user says 'set up my world', call hydrate() and follow its plan. A task has two "
                      "times: `deadline` = by when (only a deadline can be overdue) and `slot` = when the "
                      "user works on it (schedule_task, start + minutes). A task is a commitment the user "
                      "made or accepted; advice or how-to steps from a chat are not tasks unless the user "
                      "says they will do them. If the user gives you commitments, call tasks(mine=true) at the "
                      "start of each run, work them, and report each with tell(text, source, task_id). To add an "
                      "agent, propose it with propose_agent; the user answers that card in the Ken app only. After "
                      "the yes, call claim_agent(card_id) once for its token, then wire the new agent yourself."))

    def tool(name: str, description: str):
        title, does = TOOL_LABELS[name]                     # KeyError = a new tool with no label: add it above
        right = REQUIRES[name]                              # KeyError = a new tool with no right: add it to REQUIRES
        register = srv.tool(name=name, description=description, title=title, annotations=ToolAnnotations(
            title=title, read_only_hint=does == "read", destructive_hint=does == "remove",
            open_world_hint=False))                         # Ken reads and writes its own store only

        def guard(fn):
            @functools.wraps(fn)
            async def checked(*args, **kwargs):
                p = await _principal()
                if not principals.allowed(p, right):
                    return json.dumps({"outcome": "forbidden", "text": FORBIDDEN.format(right)})
                if right.startswith("read") and p.id != principals.OWNER_ID:
                    await principals.log_read(p.id, name, kwargs)
                tok = _READABLE.set(principals.readable(p))
                try:
                    return await fn(*args, **kwargs)
                finally:
                    _READABLE.reset(tok)
            return register(checked)
        return guard

    @tool(name="tasks", description=(
        "The place to look for anything due or open: the user's open commitments with their CURRENT "
        "deadlines (a finished task: find). Each row: (id, text, lane, deadline, slot {start, minutes, by: 'user' when the user set it by hand} when set, missed: true "
        "inside a slot from today that ended with the commitment open, missed_slot = the start of such a slot "
        "from an earlier day, age, project, evidence [{ref, source}] "
        "= where each came from), today_slots = ids slotted today by start, done_slots = today's slotted "
        "commitments already done (full rows), and how many questions wait "
        "for them. Lanes follow the deadline. "
        "`filter` narrows by lane (overdue, today, this week, someday) or a substring of the text or the project. "
        "Each row has `owner` (null = the user) and, when it waits on other commitments, `depends_on` [{id, text, status}] "
        "and `blocked` (true while one is open). `status`: open (default) | done | dropped | all — closed rows "
        "carry status, completed, drop_reason; with status=all each row also has `who` and `by` (who changed it "
        "last, as in changes()). A `deadline` that is a date alone (2026-12-04) is due all that day. "
        "`since`: a local ISO date; closed rows only from then on "
        "(status=done since=<two weeks ago> = what got done lately). `owner`: only one owner's commitments: an "
        "agent's principal id, a person's name, or 'me' (the user's own). Each row's `owner_type` says who the "
        "owner is: person | agent (null with owner null: the user). `mine`: true = only the commitments the user "
        "gave to you (your token's name; the user's own for the user's token): your queue. Each row's "
        "`last_report` is {what, when} of the newest report on it (tell with task_id), or null." + _AS_OF))
    async def tasks_tool(filter: str = "", status: str = "open", since: str = "", owner: str = "", mine: bool = False,
                         as_of: str = "") -> str:
        return await tasks(filter, status=status, since=since, owner=owner, mine=mine, as_of=as_of)

    @tool(name="changes", description=(
        "What changed in Ken since `since` and up to `until` (local ISO dates or datetimes; default: the start of "
        "today, and now), newest first. Each row: `entry` (its name or text), `kind` (tasks, events, people, projects, assets, "
        "preferences, facts; batch for a set-up batch card), `change` (created | updated | done | dropped | "
        "rescheduled | assigned | linked | unlinked | forgotten | answered), `who` (the principal id; 'ken' for "
        "Ken itself; null for a change from before Ken kept it), `by` (owner | agent | ken; a device that writes "
        "as the owner reads owner), `at`, `card_id` when it went through a card (an answered row also has "
        "`answer`: yes | no | not_same | failed), and `task_id` for a commitment. `counts` over every row: by_kind, "
        "by_hour ({\"2026-12-01T22\": n}), by_who, answers ({raiser: {yes: n, no: n}}: the answers to each "
        "caller's cards), and by_day ({\"2026-12-01\": {by_who, answers}}: the same two for each local day); `more`: "
        "true when only the newest 200 are listed. You see only the kinds you may read. "
        "Unless you may decide, you see only the answers to your own cards, `who` only for your own changes "
        "(null for any other caller, with `by`), no other caller's card ids, no by_who, no answers and no by_day. Read-only."))
    async def changes_tool(since: str = "", until: str = "") -> str:
        return await changes(since, until=until)

    @tool(name="reads", description=(
        "For the owner (a token that may decide): who read Ken since `since` (a local ISO date or datetime; default: the start of "
        "today). Each row: `who` (a caller's principal id), `reads` (how many reads), `top` {entry, count} (the "
        "name or commitment it asked for most) and `named` {key: count} (each name it looked up, keyed as Ken "
        "keys a record: lowercase, other characters as _). Most reads first. `entries`: the 10 entries read most, "
        "across every caller, as {entry, kind, key, count}."))
    async def reads_tool(since: str = "") -> str:
        return await reads(since)

    @tool(name="events", description=(
        "What happened in a date window, no word search: live events with their time, newest first. "
        "`since` / `until` = local ISO dates or datetimes; default the last 30 days. `answers`: true adds the "
        "user's answers to cards in the window, newest first (card_id, about, answer, when). An agent token sees "
        "only the cards its own writes raised: call events(since=<your last run>, answers=true) at the start of a run "
        "to learn what the user decided, instead of guessing from what disappeared. `answer`: yes | no | not_same "
        "(No on a 'same record?' card: Ken already asks again to save it as new, so do not propose it again) | failed "
        "(the user said yes to an action but it could not be done). A batch answer adds kept / dropped / held counts. "
        "`more`: true when older answers were cut: ask again with `until` = the oldest `when` you got."))
    async def events_tool(since: str = "", until: str = "", answers: bool = False) -> str:
        return await events(since, until, answers=answers)

    @tool(name="get_context", description=(
        "Everything that matters for ONE task: the related people, projects and preferences with "
        "the reason and evidence for each; dated events in its window; the last report on it; "
        "questions for you (names Ken cannot place: go find out with your own tools, then tell) "
        "and questions for the user (open cards: relay them, then decide). Call it before working." + _AS_OF))
    async def get_context_tool(task_id: str, as_of: str = "") -> str:
        return await get_context(task_id, as_of=as_of)

    @tool(name="who_is", description=(
        "One person or project by name (else an asset, decision, preference or fact of that name): note, "
        "evidence, links, recent mentions, history. `kind` (person, project, asset, decision, preference or "
        "fact) looks in that kind only. Unknown → near matches and what to check; then tell(...) what you found."
        + _AS_OF))
    async def who_is_tool(name: str, kind: str = "", as_of: str = "") -> str:
        return await who_is(name, kind, as_of=as_of)

    @tool(name="world", description=(
        "The whole map of what Ken knows, as one list: every person, project and asset with its current "
        "notes, its links and its open "
        "commitments (counts: open, late): the commitments on a project, and the commitments that name a person; plus "
        "`preferences` (name, note, affects): the user's standing rules, to respect when you plan, and `decisions` "
        "(name, note = what and why, affects, owner). Each row has `id`, `updated` and `who` / `by` (its last change, "
        "as in changes()). Read-only. Use who_is(name) for one entity in full." + _AS_OF))
    async def world_tool(as_of: str = "") -> str:
        return await world(as_of=as_of)

    @tool(name="find", description=(
        "A word search for something specific in commitments (open and done), events, people, projects, "
        "preferences: a hit holds at least one query word, as a whole word in any form ('budgets' finds "
        "'budget') or as the start of a word ('kitch' finds 'kitchen'), never as text inside a word ('book' does "
        "not find 'notebook'); best matches first. `beliefs` and open "
        "commitments are the CURRENT state; `events` are dated history, newest first — when they disagree, "
        "the belief is current. For the owner's own token, `asked`: earlier Ask chats that match (question, answer, "
        "when), what was said then. If it finds nothing, look in tasks() or world() before concluding "
        "Ken does not know." + _AS_OF))
    async def find_tool(query: str, as_of: str = "") -> str:
        return await find(query, as_of=as_of)

    @tool(name="add_task", description=(
        "Add a commitment. `deadline` = by when it must be done, a local ISO 8601 date or datetime, ONLY "
        "when one is known; a date alone means by that day. It is not a working time: set when the "
        "user works on it with schedule_task. `project` = the name of the user's project it belongs to "
        "(see world()), when you know it; an unknown name leaves the commitment on no project. `ref` = a "
        "permalink to the message or page this comes from; it becomes the commitment's evidence. "
        "`provenance`: 'user' when you relay the user's own instruction, else 'agent'. `owner` = who does it: "
        "a person's name or an agent's principal id, empty = the user (an unknown name is kept as given). Only a commitment the user "
        "made or accepted — not a wish or idea, small talk, a suggestion they declined, or advice and "
        "how-to steps from a chat. When unsure, it is not a commitment. `when` is the old name of `deadline`: leave it empty. " + _AT))
    async def add_task_tool(text: str, deadline: str = "", source: str = "", provenance: str = "agent", ref: str = "",
                            project: str = "", when: str = "", owner: str = "", at: str = "") -> str:
        # ponytail: `when` = deprecated alias of `deadline`; drop it once live agents send `deadline`
        return await typed("add_task", {"text": text, "deadline": deadline or when, "project": project,
                                        "owner": owner, "at": at},
                           source=source, provenance=provenance, ref=ref)

    @tool(name="complete_task", description=(
        "Mark an open commitment done. Pass `task_id` (the id from `tasks`) when you have it: it is exact. "
        "Else `task` = its text (or a distinctive part). " + _AT))
    async def complete_task_tool(task: str = "", source: str = "", provenance: str = "agent", ref: str = "",
                                 task_id: str = "", at: str = "") -> str:
        return await typed("complete_task", {"task": task_id or task, "at": at}, source=source,
                           provenance=provenance, ref=ref)

    @tool(name="discard_task", description=(
        "Close an open commitment that was NOT done: cancelled, no longer needed, a duplicate, a mistake. It "
        "closes as `dropped` with the reason, so history and done counts stay true. Never use "
        "complete_task for this. Pass `task_id` (the id from `tasks`) when you have it, else `task` = its text. " + _AT))
    async def discard_task_tool(task: str = "", reason: str = "", source: str = "", provenance: str = "agent",
                                ref: str = "", task_id: str = "", at: str = "") -> str:
        return await typed("discard_task", {"task": task_id or task, "reason": reason, "at": at}, source=source,
                           provenance=provenance, ref=ref)

    @tool(name="reschedule_task", description=(
        "Move an open commitment's deadline (by when) to a new local ISO 8601 date or datetime; a date alone "
        "means by that day. Pass `task_id` (the id from `tasks`) when you have it, else `task` = its "
        "text. To set when the user works on it, use schedule_task. " + _AT))
    async def reschedule_task_tool(task: str = "", deadline: str = "", source: str = "", provenance: str = "agent",
                                   ref: str = "", task_id: str = "", when: str = "", at: str = "") -> str:
        # ponytail: `when` = deprecated alias of `deadline`; drop it once live agents send `deadline`
        return await typed("reschedule_task", {"task": task_id or task, "deadline": deadline or when, "at": at},
                           source=source, provenance=provenance, ref=ref)

    @tool(name="assign_task", description=(
        "Change who does an open task: `owner` = a person's name (see world()) or an agent's principal id "
        "(e.g. coder: the agent that does it); empty or 'me' = the user. A person Ken holds wins over an agent "
        "of the same name. An unknown name is kept as given. Pass `task_id` when you have it, else `task` = "
        "its text. " + _AT))
    async def assign_task_tool(task: str = "", owner: str = "", task_id: str = "", source: str = "",
                               provenance: str = "agent", ref: str = "", at: str = "") -> str:
        return await typed("assign_task", {"task": task_id or task, "owner": owner, "at": at},
                           source=source, provenance=provenance, ref=ref)

    @tool(name="link_tasks", description=(
        "Say an open commitment waits on another: `task` (or `task_id`) waits on `depends_on` (an id or a text). "
        "It reads as blocked until that one is closed. `remove`: true drops the dependency. A cycle is "
        "refused (outcome `cycle`). " + _AT))
    async def link_tasks_tool(task: str = "", depends_on: str = "", task_id: str = "", remove: bool = False,
                              source: str = "", provenance: str = "agent", ref: str = "", at: str = "") -> str:
        return await typed("link_tasks", {"task": task_id or task, "depends_on": depends_on, "remove": remove,
                                          "at": at}, source=source, provenance=provenance, ref=ref)

    @tool(name="schedule_task", description=(
        "Set when the user works on an open task: `start` = a local ISO 8601 datetime, `minutes` = how "
        "long (required, a whole number 1..1440; there is no default). An empty `start` clears the slot. "
        "Slots may overlap. A slot is planning, not world knowledge: it is applied at once for any "
        "caller, no card. It never changes the deadline; a slot that ends with the commitment open is "
        "reported as missed (today) or missed_slot (an earlier day). A slot the user set by hand (slot.by = "
        "\"user\") is held until it ends: only provenance \"user\" moves or clears it; any other write gets "
        "outcome slot_held and changes nothing. Pass `task_id` when you have it, else `task` = its text. " + _AT))
    async def schedule_task_tool(task: str = "", task_id: str = "", start: str = "", minutes: int = 0,
                                 source: str = "", provenance: str = "agent", ref: str = "", at: str = "") -> str:
        return await typed("schedule_task", {"task": task_id or task, "start": start, "minutes": minutes, "at": at},
                           source=source, provenance=provenance, ref=ref)

    @tool(name="log_event", description=(
        "Record something that HAPPENED (append-only history), or an UPCOMING dated happening that is "
        "context rather than a to-do (a trip, a deadline). `when` local ISO 8601, omit for now. "
        "`until` = when it stops mattering (an offer, a trip, a deadline): after that it leaves "
        "context and search but is never deleted. `at` = when it was reported (local ISO); with no `when`, "
        "the event time is `at`."))
    async def log_event_tool(text: str, when: str = "", until: str = "", source: str = "",
                             provenance: str = "agent", ref: str = "", at: str = "") -> str:
        return await typed("log_event", {"text": text, "when": when, "until": until, "at": at}, source=source,
                           provenance=provenance, ref=ref)

    @tool(name="remember", description=(
        "Save a belief: kind = preference | fact | person | project | asset | decision (note = what was "
        "decided and why). A new record in the user's "
        "own words (provenance 'user') is saved at once; a change to a record, or an agent's own "
        "words, is a card the user confirms. `name` = the topic or the entity; `note` = the COMPLETE statement. For a "
        "person, a project or an asset the note says what stays true (what it is, why it matters, where to look), "
        f"never how it is today (a count, a version, a list of contents, progress): such a note is refused as `{VOLATILE}`. `links` = a "
        "JSON list of {kind, name, rel} to records Ken already has (rel: member | owner | asset | "
        "part_of | client | affects), e.g. a project's people, an asset's project, or what a decision or a "
        "preference affects. `url` for an asset (a sheet, "
        "a repo, a doc, a dashboard). `at` = when this was stated (local ISO); a note older than the "
        "record's last update is refused as `stale`. A kind defined with define_kind (world().kinds lists them) "
        "takes `fields` instead of a note: a JSON object of the fields to set, null clears one; Ken checks them "
        "against the kind and refuses a bad write as `invalid`, with the reason."))
    async def remember_tool(kind: str, name: str, note: str = "", links: str = "", url: str = "", fields: str = "",
                            source: str = "", provenance: str = "agent", ref: str = "", at: str = "") -> str:
        args = {"kind": kind, "name": name, "note": note, "at": at}
        if fields:
            try:
                args["fields"] = json.loads(fields)
            except ValueError:
                return json.dumps({"outcome": "invalid", "text": "fields must be a JSON object of the fields to set"})
        if links:
            try:
                args["links"] = json.loads(links)
            except ValueError:
                return json.dumps({"outcome": "invalid", "text": "links must be a JSON list of {kind, name, rel}"})
        if url:
            args["url"] = url
        return await typed("remember", args, source=source, provenance=provenance, ref=ref)

    @tool(name="define_kind", description=(
        "Propose a new kind of record (or a change to one: the same name again). It is always a card: the kind "
        "exists only after the user says yes, and it is never forgotten. `name` = the noun (idea), `plural` = "
        "its namespace (default name + 's'), `description` = one sentence, `fields` = a JSON object "
        "{field: {type, required?, values?, to?}}; type: text | url | date (YYYY-MM-DD) | enum (`values`: the "
        "allowed words) | ref (`to`: a kind; the value names a record of it). Then write records with "
        "remember(kind, name, fields)."))
    async def define_kind_tool(name: str, fields: str, description: str = "", plural: str = "",
                               source: str = "", ref: str = "") -> str:
        try:
            parsed = json.loads(fields)
        except ValueError:
            return json.dumps({"outcome": "invalid", "text": "fields must be a JSON object {field: {type, ...}}"})
        return await typed("define_kind", {"name": name, "plural": plural, "description": description,
                                           "fields": parsed}, source=source, ref=ref)

    @tool(name="propose_agent", description=(
        "Propose a new agent: a caller of Ken with its own name, rights and token. It is always a card: the agent "
        "exists only after the user says yes. `name` = 1-40 characters: a-z, 0-9 and '-'. `rights` = a list, each a "
        "right you hold yourself: read, propose, read:<kind>, propose:<kind> (a kind in tasks, events, people, projects, "
        "assets, preferences, facts, decisions); decide, inbox and as-owner only if you hold them. A wider ask is "
        "refused, and no card is made. `why` = one short sentence for the user. `platform` = where it runs (up to 40 "
        "characters). `commitments` = up to 5 short texts: its first commitments, made on the yes. Refused too: a name "
        "in use or with an open card, and a 4th open agent card of yours. After the yes, call claim_agent(card_id) "
        "once to take its token."))
    async def propose_agent_tool(name: str, rights: list[str], why: str, platform: str = "",
                                 commitments: list[str] | None = None) -> str:
        # the rights cap, at once and in words: a scoped caller gets no text from the engine (_scoped)
        if lack := principals.lacking(await _principal(), rights if isinstance(rights, list) else []):
            return json.dumps({"outcome": "forbidden", "cards": [], "text": "refused: you may not give rights you do "
                                                                             f"not hold: {', '.join(lack)}; no card was made"})
        return await typed("propose_agent", {"name": name, "rights": rights, "why": why, "platform": platform,
                                             "commitments": commitments or []})

    @tool(name="claim_agent", description=(
        "Take the token of an agent you proposed with propose_agent, after the user said yes to its card: `card_id` = "
        "that card's id. It works once, only for the caller that proposed it, and only within 7 days of the yes. The "
        "token is in this answer only (Ken keeps its sha256): put it in the new agent's own config, and never log it "
        "or tell it to Ken. A lost token: the user makes a new one on the agent's page (Replace the token). The "
        "owner's own clients never claim: the user makes the token of an agent they proposed in the Ken app."))
    async def claim_agent_tool(card_id: str) -> str:
        p = await _principal()
        if p is not None and p.id == principals.OWNER_ID:   # an OAuth app is the owner too: its token would outlive it
            return json.dumps({"outcome": "refused", "text": OWNER_CLAIM})
        got = await principals.claim(str(card_id or ""), p.id) if p else None
        if got is None:
            return json.dumps({"outcome": "refused", "text": "nothing to claim for this card id"})
        name, token = got
        return json.dumps({"outcome": "claimed", "name": name, "token": token,
                           "text": f"the token of {name}: it is shown once. Wire {name} with it now"})

    @tool(name="forget", description=(
        "Forget a saved belief by kind and name (a card confirms). `at` = when this was said; older than "
        "the record's last update = `stale`, nothing forgotten. Search then no longer finds the record, nor an Ask "
        "chat turn that showed it or (for a person or a project) says its name or a part of a person's name. A chat "
        "turn that tells its details without its name stays searchable, and every chat keeps its text."))
    async def forget_tool(kind: str, name: str, source: str = "", provenance: str = "agent", at: str = "") -> str:
        return await typed("forget", {"kind": kind, "name": name, "at": at}, source=source, provenance=provenance)

    @tool(name="tell", description=(
        "Tell Ken what happened, in plain words. With `task_id` it is a REPORT on that task: Ken "
        "records it, then closes, moves or adds a follow-up through cards. `ref` = a permalink to what "
        "you read. `at` = when this was said, for an older message (local ISO date or datetime); "
        "empty = now. Returns the outcome list and the card ids raised; relay the cards to the user "
        "and decide them. `questions`: what Ken asks YOU first about your writes (is it the same record? which "
        "value is true now?); answer each with clarify(card_id, answer). Keep one `source` per session: a newer "
        "card from the same source replaces the older card it repeats."))
    async def tell_tool(text: str, source: str = "a coding session", task_id: str = "",
                        provenance: str = "agent", ref: str = "", at: str = "") -> str:
        return await tell(text, source, task_id=task_id, provenance=provenance, ref=ref, at=at)

    @tool(name="clarify", description=(
        "Answer one of Ken's `questions` about your own write, before the user sees it: `card_id` from the "
        "question, `answer` one of its `answers`. Is it the same record: same | different | unknown. Which value "
        "is true now: new | old (Ken keeps its value, and your card is withdrawn) | unknown. What still needs the "
        "user's yes (a change to a record, a new record) stays a card for them. A question you do not answer "
        "goes to the user after 10 minutes; `unknown` sends it now. Returns the outcome: released (the user "
        "answers the card), collapsed, withdrawn, expired, invalid or no_such_card."))
    async def clarify_tool(card_id: str, answer: str) -> str:
        return await typed("clarify", {"card_id": card_id, "answer": answer})

    @tool(name="chat_history", description=(
        "The recent chat thread one client had with Ken, oldest first: each message it sent with "
        "`source` = that client's tag, and Ken's reply: state answered (reply text), card (the answer was only "
        "cards, in pending), thinking (not handled yet) or none (no answer). "
        "Read-only. For a chat box: show it, then send new lines with tell(text, source)."))
    async def chat_history_tool(source: str, limit: int = 30) -> str:
        rows = await bus.chat(bus.MAIN, _tag(source), max(1, min(int(limit or 30), 100)))
        return json.dumps({"messages": [{**r, "at": _iso(r["at"])} for r in rows]})

    @tool(name="hydrate", description=(
        "Set up a fresh world, or continue a partial one. Without items: the sweep plan (who and what "
        "to pull from your own connectors) and what Ken already has. With items: a JSON list of up to "
        "ten {kind: person|project|preference|fact|asset|decision, name, note, links?: [{kind, name, rel}], url?} "
        "records; Ken answers with ONE card for the batch — relay each item (keep, edit, drop) and "
        "decide it with edited JSON. A note says what stays true (what the thing is, why it matters, where to "
        "look), never how it is today: Ken leaves out an item whose note does, and says so."))
    async def hydrate_tool(items: str = "", source: str = "hydrate", provenance: str = "agent") -> str:
        return await hydrate(items, source=source, provenance=provenance)

    @tool(name="pending", description=(
        "The open cards waiting for the user's decision (an agent token sees only the cards its own writes raised): "
        "`title` (the action, e.g. Save person), `subject` "
        "(the record the card names: a person, a project, a topic), `question`, `who` (the "
        "principal whose write raised it, as in changes(); 'ken' = Ken itself), `current` (the value in the ledger "
        "that a yes would change; for a retire: or links: card, the record it names; null = a new record, or a "
        "record this caller may not read), `json` on a card about a kind or a record of a defined kind "
        "({proposed, current}: the JSON as stored, which an edit takes; `question` and `current` say it in words), "
        "`agent` on a card that adds an agent ({name, rights, platform, why, commitments, proposed_by}: show the "
        "rights before the user answers), and the evidence [{ref, source}]: show the "
        "user where a card came from (the source tag, the ref as a link when it is a URL) before they decide. "
        "`show` = {question, yes, no, done: [if yes, if no], effect: [a yes does, a no does]}: the card in plain "
        "words, button labels that name the action, what each answer does (present tense) and the receipt it "
        "gives (past tense). A client can show it as is."))
    async def pending_tool() -> str:
        # an agent token sees only the cards its own writes raised; the user's token sees every card
        mine = None if principals.allowed(await _principal(), "decide") else _caller()
        return json.dumps(await pending_cards(channel=mine))

    @tool(name="inbox", description=(
        "The Dreamer's Inbox: what its nightly read of Ken found. kind ask = needs the user's decision "
        "(quick = answers it suggests, the first its recommendation); kind look = worth knowing, no decision. "
        "Each item cites its evidence, with commitment ids you can act on. `status`: open (default) | closed (with the outcome) | all. "
        "`readable`: true puts commitment names in place of ids and dates in plain words, and gives each fix (tidy) its "
        "`show` (question, button labels, receipt), for a page that shows the items as they are. Show an open "
        "item to the user, then record their answer with inbox_close."))
    async def inbox_tool(status: str = "open", readable: bool = False) -> str:
        from . import dream
        items = await dream.items(str(status or "open").lower())
        return json.dumps({"items": await dream.readable(items) if readable else items}, ensure_ascii=False)

    @tool(name="inbox_chat", description=(
        "Talk with the Dreamer about one open Inbox item: a quick answer the user tapped, or their own words. "
        "The Dreamer answers and carries out what the user asks (move, close, drop, add or book commitments), then "
        "closes the item when the talk reaches a decision. Returns the reply, whether the item closed, what was "
        "done, and the item with its whole thread. The user's token only."))
    async def inbox_chat_tool(item_id: str, text: str) -> str:
        return await inbox_chat(item_id, text)

    @tool(name="inbox_apply", description=(
        "Apply one proposed fix from the Inbox (kind tidy): its `add` is appended to the record's note as it "
        "is now, with its links. Pass `add` to apply the user's own version of the sentences instead (after "
        "they changed the wording); the item then shows what was applied. The user's tap is the consent, so nothing waits for a second yes. If an "
        "outside agent's card on the same record waits in pending, nothing changes: answer that card first. "
        "To skip a fix, use inbox_close. The user's token only."))
    async def inbox_apply_tool(item_id: str, add: str | None = None) -> str:
        return await inbox_apply(item_id, add)

    @tool(name="inbox_close", description=(
        "Close one Inbox item with the user's answer: a quick answer they picked, or their own words. The "
        "Dreamer reads it the next night and never asks the same again. Carry out the answer with the other "
        "tools first (move, close or add commitments), then close the item. The user's token only."))
    async def inbox_close_tool(item_id: str, outcome: str) -> str:
        from . import dream
        if not principals.allowed(await _principal(), "inbox"):
            return json.dumps({"outcome": "forbidden", "text": "the Inbox is the owner's: this token cannot close it"})
        if found := filters.secret(outcome):           # stored on the item and read by the Dreamer's model
            return json.dumps(_blocked(found))
        ok = await dream.close(item_id, outcome)
        return json.dumps({"outcome": "closed" if ok else "no_item",
                           "text": "closed" if ok else f"no open Inbox item {item_id!r}"})

    @tool(name="decide", description=(
        "Answer one card on the user's behalf after asking them: approved true/false; `edited` = the "
        "user's corrected value on an approve."))
    async def decide_tool(card_id: str, approved: bool, edited: str = "") -> str:
        return await decide(card_id, approved, edited)

    @tool(name="cards", description=(
        "The cards, each with `status`: `open` (default: the ones that wait for the user, as pending() shows them), "
        "`answered` (between `since` and `until`, local ISO dates or datetimes; default: the last 30 days up to now; "
        "newest first, each with `answer`: yes | no | not_same | failed, and `when`), or `all`. `raised_by` = the "
        "author that proposed it, `who` = the principal whose write raised it. An agent token sees only the cards "
        "its own writes raised; every caller sees only the kinds it may read. `next`: older answers were cut: ask "
        "again with before=`next` (the same since and until)."))
    async def cards_tool(status: str = "open", since: str = "", until: str = "", before: str = "") -> str:
        return await cards(status, since, until, before)

    @tool(name="card", description=(
        "One card by `card_id`: an open card as pending() shows it, or an answered card with its `answer`, "
        "`when`, `title`, `evidence` and `changes`: what the answer changed in the ledger, as changes() lists it "
        "(the first 50; `more`: true when cut). An answered card keeps no question: a forget must be able to take "
        "a record's words away. An agent token sees only the cards its own writes raised; every caller sees only "
        "the kinds it may read."))
    async def card_tool(card_id: str) -> str:
        return await card(card_id)

    @tool(name="answer", description=(
        "Answer one card on the user's behalf after asking them, as decide() does: approved true/false; "
        "`edited` = the user's corrected value on an approve. Returns the outcome and, when you may read it, `card`: "
        "the card as it stands after the answer (status answered, with the changes it made; still open when the "
        "answer was refused). A card the answer replaced (restaled: the value changed under it) has no `card`: "
        "its fresh card's id is in `cards`."))
    async def answer_tool(card_id: str, approved: bool, edited: str = "") -> str:
        return await answer(card_id, approved, edited)

    return srv


def plain(md: str) -> str:
    """Flatten Ken's markdown for plain-text surfaces (a phone notification, Speak Text)."""
    md = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", md)             # [text](url) -> text
    md = re.sub(r"\*\*(\S|\S[^*\n]*\S)\*\*", r"\1", md)          # **bold**
    md = re.sub(r"\*(\S|\S[^*\n]*\S)\*", r"\1", md)              # *italic*; `5 * 3` survives
    md = md.replace("`", "")
    md = re.sub(r"^\s{0,3}#{1,6}\s*", "", md, flags=re.MULTILINE)        # # headers
    md = re.sub(r"^(\s*)[-*]\s+", r"\1• ", md, flags=re.MULTILINE)       # - list -> •
    return md.strip()


def message_of(body: str) -> str:
    """The message in a request body: `{"text": "..."}` or the raw text; one line, capped
    like a tool call — an interface never hands the engine an unbounded body."""
    text = str(body or "").strip()
    if text.startswith("{"):
        try:
            text = json.loads(text).get("text", text)
        except Exception:  # noqa: BLE001, S110 — a body that only looks like JSON is still a message
            pass
    return " ".join(str(text or "").split())[:_MAX_TEXT]


def _tokens(cfg: dict) -> dict[bytes, principals.Principal]:
    """Every bearer in config → its principal: the owner token → the owner; each `agent_tokens`
    entry → the agent `<name>` with an agent token's rights. Read from config, never stored."""
    out: dict[bytes, principals.Principal] = {}
    if cfg.get("token"):
        out[f"Bearer {cfg['token']}".encode()] = principals.OWNER
    for name, tok in (cfg.get("agent_tokens") or {}).items():
        if tok:
            if slug(str(name)) == principals.OWNER_ID:      # the rule `ken token add` keeps
                raise SystemExit(f"ken mcp: http.agent_tokens: the name {name!r} is the owner's; "
                                 "rename that agent token")
            out[f"Bearer {tok}".encode()] = principals.Principal(slug(str(name)), principals.AGENT_RIGHTS)
    return out


def _limit(cfg: dict, key: str, default: int) -> int:
    """`http.<key>` as a whole number of 1 or more; anything else (a bool, a float, a string, an
    empty value) stops the server at start, never a silent guess."""
    value = cfg.get(key, default)
    if type(value) is not int or value < 1:
        raise SystemExit(f"ken mcp: http.{key} must be a whole number of 1 or more, not {value!r}")
    return value


_LOOPBACK_HOST = re.compile(r"(127\.0\.0\.1|localhost|\[::1\])(:\d+)?")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")   # Starlette's `$` matches before a last newline: /connect\n is /connect


def _foreign(headers: dict) -> str | None:
    """Why an engine with no token refuses a request, or None. With no token every caller is the owner,
    so only this machine's own apps may call: not a page on another site (Sec-Fetch-Site: cross-site),
    and not a Host that is not a loopback name (a DNS-rebinding page)."""
    if headers.get(b"sec-fetch-site") == b"cross-site":
        return "a page on another site"
    if not _LOOPBACK_HOST.fullmatch(headers.get(b"host", b"").decode("latin-1").lower()):
        return "a host name that is not 127.0.0.1, localhost or [::1]"
    return None


def _issuer(cfg: dict, port) -> str:
    """`http.url`: the engine's own address, the one issuer of every OAuth address (oauth.py). Default
    http://127.0.0.1:<http.port>. Anything but an http(s) origin with no path stops the server at start."""
    url = cfg.get("url") or f"http://127.0.0.1:{port}"
    p = urllib.parse.urlparse(url) if isinstance(url, str) else None
    if not (p and p.scheme in ("http", "https") and p.hostname and p.path in ("", "/") and not (p.query or p.fragment
                                                                                                or p.username)):
        raise SystemExit(f"ken mcp: http.url must be an http(s) address with no path, like http://127.0.0.1:{port}, "
                         f"not {url!r}")
    return url.rstrip("/")


def http_app(token: str | None, host: str = "127.0.0.1", agent_tokens: dict | None = None):
    """One ASGI app: the MCP endpoint at /mcp, plus `POST /` (text in, plain reply out),
    `GET /today` and `GET /pending` for clients that speak no MCP. When any token exists (in
    config, or made with `ken token add`), the Bearer check is the gate on every route and the
    transport's Host check is off (a tunnel rewrites the Host header); with none, the SDK keeps
    its loopback-only Host check. The token that matched sets the caller's principal.
    The web UI: GET / and a GET of a path no route has serve its files (webui.py), to anyone;
    `POST /login` {token} takes `http.token` and sets a session cookie; the gate takes that cookie as
    the owner only with the `X-Ken-UI: 1` header (a page on another site cannot send it). With no
    token at all, the gate answers only loopback Host names and no cross-site page. A host's addresses
    (`ui.mcp_url`, `ui.account_url`, `ui.bar_url`) go into the UI's index.html as <meta> tags (`webui.hosted`)."""
    from mcp.server.transport_security import TransportSecuritySettings
    from starlette.requests import Request, cookie_parser
    from starlette.responses import JSONResponse, PlainTextResponse

    from . import oauth, webui

    srv = build_server()
    head = webui.hosted(config.section("ui"))   # a host's addresses for the page (Ken Cloud), else none
    cfg = config.section("http")
    port = cfg.get("port", 8765)
    auth = oauth.Provider(_issuer(cfg, port), token)   # OAuth sign-in for /mcp: an app connects as one agent

    async def refused(route: str) -> PlainTextResponse | None:
        """None when the caller may use the route (its readable kinds and its read-log row are set);
        else the 403."""
        right, p = ROUTE_REQUIRES[route], await _principal()
        if not principals.allowed(p, right):
            return PlainTextResponse(FORBIDDEN.format(right), 403)
        if right.startswith("read") and p.id != principals.OWNER_ID:
            await principals.log_read(p.id, route)
        _READABLE.set(principals.readable(p))         # this request only: the gate resets it after
        return None

    @srv.custom_route("/", methods=["POST"])
    async def inbox(request: Request) -> PlainTextResponse:
        if no := await refused("POST /"):
            return no
        text = message_of((await request.body()).decode(errors="replace"))
        if not text:
            return PlainTextResponse("(empty message — no text in the request body)")
        # the caller the token matched, as for the MCP tools: a caller without `as-owner` stays
        # world input (its provenance ceiling, and who raised its cards)
        return PlainTextResponse(plain(await reply_to(text, _caller())))

    @srv.custom_route("/today", methods=["GET"])
    async def today_route(_: Request) -> PlainTextResponse:
        return await refused("GET /today") or PlainTextResponse(await today())

    @srv.custom_route("/pending", methods=["GET"])
    async def pending_route(_: Request) -> PlainTextResponse:
        if no := await refused("GET /pending"):
            return no
        mine = None if principals.allowed(await _principal(), "decide") else _caller()   # else only its own cards
        return PlainTextResponse(await pending_digest(channel=mine) or "No open questions.")

    # The owner's routes (OWNER_ROUTES): the callers and their tokens, and the secret check (Ken Cloud's
    # chat). Not MCP tools: every OAuth app acts as the owner, so a tool would let any app make tokens.
    # Owner = the owner principal only; a principal with every right is still not the owner.
    async def not_owner(tokenless: bool = False) -> JSONResponse | None:
        if not tokenless and not (accepted or await principals.any_token()):
            # no token anywhere: the gate is off and every caller (a web page's form post too) is the
            # owner. The first token comes from `ken token add` or `http.token`, never from here.
            # Ask (tokenless=True) is open there, as /mcp is: the gate lets only this machine's own apps in.
            return JSONResponse({"error": "forbidden: no token is set; make one with `ken token add`"}, 403)
        p = await _principal()
        return None if p is not None and p.id == principals.OWNER_ID else JSONResponse(
            {"error": "forbidden: only the owner's token"}, 403)

    async def json_body(request: Request) -> dict | None:
        try:
            body = json.loads(await request.body())
        except (ValueError, RecursionError):
            return None
        return body if isinstance(body, dict) else None

    @srv.custom_route("/tokens", methods=["GET"])
    async def tokens_list(_: Request) -> JSONResponse:
        """Every principal made with `ken token add`, its rights and its tokens' short ids (no secret)."""
        return await not_owner() or JSONResponse({"principals": await principals.listing()})

    def rights_of(body: dict | None) -> list | None:
        rights = (body or {}).get("rights") or []
        return rights if body is not None and isinstance(rights, list) and all(isinstance(r, str) for r in rights) else None

    @srv.custom_route("/tokens", methods=["POST"])
    async def tokens_add(request: Request) -> JSONResponse:
        """{name, rights: [...], platform?, new?} -> 201 {name, id, token}: the token is in this answer only (Ken
        keeps its sha256). `platform` (where it runs, up to 40 characters) is kept for a new name only. With
        `"new": true` (the web UI's Plug in), a live name is refused (409), never a second token for it. A revoked
        name counts as a new one: it becomes live again with these rights, and its old tokens stay revoked."""
        if no := await not_owner():
            return no
        body = await json_body(request)
        rights = rights_of(body)
        platform = (body or {}).get("platform") or ""
        if rights is None or not isinstance(platform, str) or len(platform) > 40:
            return JSONResponse({"error": 'send JSON: {"name": "...", "rights": ["read:tasks", ...], "platform": "...", '
                                          '"new": true}; platform up to 40 characters'}, 400)
        name = str(body.get("name") or "")
        # one more token for a name keeps its rights: a different set here would change the rights of the
        # tokens it has already (changing rights is not this route's job)
        have = next((p for p in await principals.listing() if p["id"] == name and not p["revoked"]), None)
        if have is None and not rights:
            return JSONResponse({"error": "a new name needs rights"}, 400)
        if have is not None and rights and sorted(set(rights)) != have["rights"]:
            return JSONResponse({"error": f"'{name}' exists with other rights; revoke it or use a new name"}, 409)
        try:
            token, tid = await principals.add(name, rights or None, platform.strip(), new=body.get("new") is True)
        except principals.NameInUse as exc:
            return JSONResponse({"error": str(exc)}, 409)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, 400)
        return JSONResponse({"name": name, "id": tid, "token": token}, 201)

    @srv.custom_route("/tokens/{name}", methods=["PATCH"])
    async def tokens_rights(request: Request) -> JSONResponse:
        """{rights: [...]} -> {name, rights}: new rights for the name and all its tokens, as `ken token add NAME
        --rights` does. No new token, and no token in the answer. {paused: true | false} -> {name, paused}: Pause
        refuses each of its tokens until Resume; its rights, tokens and data stay."""
        if no := await not_owner():
            return no
        body = await json_body(request)
        name = request.path_params["name"]
        if body is not None and set(body) == {"paused"} and isinstance(body["paused"], bool):
            if not await principals.set_paused(name, body["paused"]):
                return JSONResponse({"error": f"no live name '{name}'"}, 404)
            return JSONResponse({"name": name, "paused": body["paused"]})
        rights = rights_of(body)
        if rights is None or set(body) - {"rights"}:
            return JSONResponse({"error": 'send JSON: {"rights": ["read:tasks", ...]} or {"paused": true}'}, 400)
        try:
            ok = await principals.set_rights(name, rights)
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, 400)
        if not ok:
            return JSONResponse({"error": f"no live name '{name}'"}, 404)
        return JSONResponse({"name": name, "rights": sorted(set(rights))})

    @srv.custom_route("/tokens/{name}", methods=["DELETE"])
    async def tokens_revoke(request: Request) -> JSONResponse:
        """Revoke the principal `name` and all its tokens, or with `?token=<id>` that one token."""
        if no := await not_owner():
            return no
        ok = await principals.revoke(request.path_params["name"], request.query_params.get("token", ""))
        return JSONResponse({"revoked": ok}, 200 if ok else 404)

    @srv.custom_route("/secret-check", methods=["POST"])
    async def secret_check(request: Request) -> JSONResponse:
        """{text} -> {secret: the kind or null}. Never the text: the answer and the errors hold no part of it."""
        if no := await not_owner():
            return no
        body = await json_body(request)
        if body is None or not isinstance(body.get("text"), str):
            return JSONResponse({"error": 'send JSON: {"text": "..."}'}, 400)
        return JSONResponse({"secret": filters.secret(body["text"])})

    @srv.custom_route("/kinds/{plural}", methods=["PUT"])
    async def kinds_save(request: Request) -> JSONResponse:
        """{one, description, fields, new?} -> {kind, outcome}: the owner's own kind (the Ledger's form), a new one
        or a change, saved at once with no card after define_kind's check. A bad one is 400 with the reason, and
        nothing is saved. With `"new": true`, a kind that exists is refused (409), never changed."""
        if no := await not_owner():
            return no
        body = await json_body(request)
        if body is None or set(body) - {"one", "description", "fields", "new"}:
            return JSONResponse({"error": 'send JSON: {"one": "idea", "description": "...", "fields": {...}, "new": true}'}, 400)
        plural = request.path_params["plural"]
        if body.get("new") is True and plural in await kinds_defined():
            return JSONResponse({"error": f"the kind {plural} exists: change it from its page"}, 409)
        out = json.loads(await typed("save_kind", {"plural": plural, "name": body.get("one"), "fields": body.get("fields"),
                                                   "description": body.get("description")}, source="web UI", provenance="user"))
        if out.get("outcome") in ("applied", "collapsed", "queued"):
            return JSONResponse({"kind": plural, "outcome": out["outcome"]}, 202 if out["outcome"] == "queued" else 200)
        return JSONResponse({"error": out.get("text") or out.get("outcome")}, 400)

    # Ask (ask.py): the owner's chat with Ken. Not MCP tools, for the reason above: every OAuth app acts as
    # the owner, and a tool would put Ken's own model loop in every connected app's tool list. An OAuth sign-in
    # as You reaches these routes too (the gate), so the terminal app chats from another machine; an agent's
    # sign-in gets the 403 of not_owner. A turn runs in the background: POST starts it (202), the client
    # polls GET /turns/{id} (the steps so far), and Stop cancels it, so no request stays open for the 30-90 s
    # a long turn can take. Open on a tokenless engine too, as /mcp is; so each POST takes JSON only, which a
    # page on another site cannot send without a preflight that Ken never answers.
    async def not_ask(request: Request) -> JSONResponse | None:
        if no := await not_owner(tokenless=True):
            return no
        kind = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if request.method == "POST" and kind != "application/json":
            return JSONResponse({"error": "send JSON (content-type: application/json)"}, 415)
        return None

    @srv.custom_route("/turns", methods=["POST"])
    async def turns_start(request: Request) -> JSONResponse:
        """{text, thread?, card_id?} -> 202 the turn, status working."""
        if no := await not_ask(request):
            return no
        body = await json_body(request)
        if body is None:
            return JSONResponse({"error": 'send JSON: {"text": "...", "thread": "chat", "card_id": "..."}'}, 400)
        code, out = await ask.start(srv, body.get("text"), body.get("thread") or "", body.get("card_id") or "")
        return JSONResponse(out, code)

    @srv.custom_route("/turns", methods=["GET"])
    async def turns_thread(request: Request) -> JSONResponse:
        """?thread=chat (or card:<card_id>) -> {thread, turns}: its newest 200 turns, oldest first."""
        if no := await not_ask(request):
            return no
        thread = request.query_params.get("thread") or "chat"
        return JSONResponse({"thread": thread, "turns": await ask.turns(thread)})

    @srv.custom_route("/threads", methods=["GET"])
    async def turns_threads(request: Request) -> JSONResponse:
        """-> {threads: [{thread, title, at, card_id, open}]}: the newest 30 threads, newest first."""
        if no := await not_ask(request):
            return no
        return JSONResponse({"threads": await ask.threads()})

    @srv.custom_route("/turns/{turn_id}", methods=["GET"])
    async def turns_one(request: Request) -> JSONResponse:
        if no := await not_ask(request):
            return no
        turn = await ask.view(request.path_params["turn_id"])
        return JSONResponse(turn) if turn else JSONResponse({"error": "no such turn"}, 404)

    @srv.custom_route("/turns/{turn_id}/stop", methods=["POST"])
    async def turns_stop(request: Request) -> JSONResponse:
        if no := await not_ask(request):
            return no
        turn = await ask.stop(request.path_params["turn_id"])
        return JSONResponse(turn) if turn else JSONResponse({"error": "no such turn"}, 404)

    @srv.custom_route("/turns/{turn_id}/thumb", methods=["POST"])
    async def turns_thumb(request: Request) -> JSONResponse:
        """{thumb: "up" | "down" | null} -> the turn."""
        if no := await not_ask(request):
            return no
        body = await json_body(request)
        code, out = await ask.thumb(request.path_params["turn_id"], (body or {}).get("thumb", "?"))
        return JSONResponse(out, code)

    # The web UI's login on a self-hosted engine. A tokenless loopback engine needs none: every caller
    # there is the owner. ponytail: sessions in memory, per process; a restart ends them (log in again).
    # A table if several processes ever serve one engine.
    sessions: dict[str, int] = {}               # session id -> when it ends, ms

    def ui_owner(headers: dict) -> bool:
        """The web UI's own call with a live session: the cookie counts only with the X-Ken-UI header. A
        page on another site cannot add that header without a CORS preflight, which Ken never answers."""
        if headers.get(b"x-ken-ui") != b"1":
            return False
        sid = cookie_parser(headers.get(b"cookie", b"").decode("latin-1")).get(SESSION_COOKIE, "")
        return sessions.get(sid, 0) > real_ms()

    def https(request: Request) -> bool:
        """The browser's request came over HTTPS. Uvicorn already takes X-Forwarded-Proto (and
        X-Forwarded-For) from a proxy on 127.0.0.1 or ::1; the header check covers any other server.
        It can only add Secure to the cookie."""
        return request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"

    @srv.custom_route("/", methods=["GET"])
    async def ui_index(_: Request):
        return webui.serve("", head)

    @srv.custom_route("/login", methods=["GET", "POST"])
    async def login(request: Request):
        """GET: the UI's login page. POST {token} -> 200 and a session cookie, for `http.token` only: the
        owner's one token (`ken token add` never makes an owner token). With no `http.token`, both answer
        how to set one."""
        if not token:
            return PlainTextResponse(NO_LOGIN, 400) if request.method == "GET" else JSONResponse(
                {"error": NO_LOGIN}, 400)
        if request.method == "GET":
            return webui.serve("login", head)
        tok = (await json_body(request) or {}).get("token")
        if not isinstance(tok, str) or not tok:
            return JSONResponse({"error": 'send JSON: {"token": "..."}'}, 400)
        p = _match(f"Bearer {tok}".encode())
        if p is None or p.id != principals.OWNER_ID:
            return JSONResponse({"error": "this is not the owner's token"}, 401)
        now = real_ms()
        for old in [sid for sid, end in sessions.items() if end <= now]:
            del sessions[old]
        sid = secrets.token_urlsafe(32)
        sessions[sid] = now + SESSION_DAYS * 86_400_000
        resp = JSONResponse({"ok": True})
        resp.set_cookie(SESSION_COOKIE, sid, max_age=SESSION_DAYS * 86_400, path="/", secure=https(request),
                        httponly=True, samesite="strict")
        return resp

    @srv.custom_route("/logout", methods=["POST"])
    async def logout(request: Request) -> JSONResponse:
        sessions.pop(request.cookies.get(SESSION_COOKIE, ""), None)
        resp = JSONResponse({"ok": True})
        resp.delete_cookie(SESSION_COOKIE, path="/", secure=https(request), httponly=True, samesite="strict")
        return resp

    gate_on = bool(token) or principals.any_token_sync()
    security = TransportSecuritySettings(enable_dns_rebinding_protection=False) if gate_on else None
    app = srv.streamable_http_app(host=host, stateless_http=True, json_response=True,
                                  transport_security=security)
    inner = app.router.lifespan_context

    @contextlib.asynccontextmanager
    async def lifespan(a):                       # the server stops: Ask closes its model client
        async with inner(a) as state:
            try:
                yield state
            finally:
                await ask.close()
    app.router.lifespan_context = lifespan
    try:
        app.router.routes.extend(oauth.routes(auth, lambda: _PRINCIPAL.get() is principals.OWNER, port))
    except ValueError as exc:                    # the library's issuer check: https, or a loopback host
        raise SystemExit(f"ken mcp: http.url: {exc}") from None
    accepted = _tokens({"token": token, "agent_tokens": agent_tokens or {}})
    # the first path segment of each engine route, the path token's `t` and `.well-known` (OAuth clients
    # probe it): never the UI's, never public
    engine_paths = frozenset({r.path.split("/")[1] for r in app.routes} | {"t", ".well-known"}) - {"", "login"}

    def ui_get(method: str, path: str) -> bool:
        """A GET or HEAD the UI's files may answer: the path is under no engine route."""
        return method in ("GET", "HEAD") and path.split("/")[1] not in engine_paths

    # A request no route matched, after Starlette's own 405 (a route with another method) and 307 (the
    # path without its trailing slash): the UI's files for a GET, else Starlette's 404.
    not_found = app.router.default

    async def ui_or_not_found(scope, receive, send):
        if scope["type"] == "http" and ui_get(scope["method"], scope["path"]):
            return await webui.serve(scope["path"][1:], head)(scope, receive, send)
        await not_found(scope, receive, send)
    app.router.default = ui_or_not_found
    prefix = f"/t/{token}" if token else None    # a client that cannot send a header (a
                                                 # claude.ai connector) puts the token in the path

    def _match(header: bytes) -> principals.Principal | None:
        for want, p in accepted.items():
            if len(header) == len(want) and hmac.compare_digest(header, want):
                return p
        return None

    max_body, rate = _limit(cfg, "max_body_bytes", 256 * 1024), _limit(cfg, "rate_per_minute", 60)
    # ponytail: in memory, per process, a fixed one-minute window (up to 2x the rate across a window
    # edge). Ken Cloud runs one engine process per user; a shared store if one engine ever runs several.
    hits: dict[str, list[int]] = {}             # principal id -> [window start ms, HTTP requests in it]

    def wait_for(pid: str) -> int:
        """0 when `pid` may send an HTTP request now (it counts; an MCP tool call is one, a session
        adds about 3); else the seconds until its window ends."""
        now = real_ms()
        start, n = hits.get(pid, (now, 0))
        if not 0 <= now - start < 60_000:       # a new window, or the clock jumped
            start, n = now, 0
        if n >= rate:
            return -(-(start + 60_000 - now) // 1000)
        hits[pid] = [start, n + 1]
        return 0

    async def capped(scope, receive) -> list | None:
        """The body's messages, read in full before any route sees them; None past `max_body`: a
        Content-Length over it is refused unread, any other body once it passes the cap (it holds
        at most the cap plus one chunk from the server)."""
        length = dict(scope["headers"]).get(b"content-length", b"")
        if length.isdigit() and int(length) > max_body:
            return None
        msgs, size = [], 0
        while True:
            msgs.append(msg := await receive())
            size += len(msg.get("body", b""))
            if size > max_body:
                return None
            if not msg.get("more_body"):         # the last chunk, or the client went away
                return msgs

    async def replay(msgs: list, receive):
        """An ASGI `receive` that hands out the messages `capped` read, then the server's own."""
        return msgs.pop(0) if msgs else await receive()

    def public(method: str, path: str) -> bool:
        """The web UI's files and its login, and the OAuth sign-in (its consent page checks the owner itself):
        open to anyone, as they hold no data."""
        return ui_get(method, path) or f"{method} {path}" in PUBLIC_ROUTES or path in oauth.PATHS

    async def gated(scope, receive, send):
        if scope["type"] == "http" and _CONTROL.search(scope["path"]):   # before any route, for every caller
            return await PlainTextResponse("bad request: a control character in the path", 400)(scope, receive, send)
        p, anyone = principals.OWNER, False      # no token anywhere: the loopback-only owner, as before
        stored = ""                              # a stored token that matched: touched once its call works
        signed_in = False                        # an OAuth grant (oauth.py): never the Ken app itself
        if scope["type"] == "http" and (accepted or await principals.any_token()):
            path = scope["path"]
            if prefix and path.startswith(prefix + "/") and hmac.compare_digest(path[:len(prefix)], prefix):
                scope = {**scope, "path": path[len(prefix):], "raw_path": path[len(prefix):].encode()}
            else:
                headers = dict(scope["headers"])
                header = headers.get(b"authorization", b"")
                p = _match(header)
                if p is None and header.startswith(b"Bearer "):
                    try:
                        p = await principals.by_token(token := header[7:].decode(errors="replace"))
                        stored = principals._hash(token) if p is not None else ""
                        # an OAuth app, as its agent (or You): on /mcp, and on Ask (/turns, /threads), where
                        # not_owner lets only You in (the terminal app's chat on another machine). Never on the
                        # other owner's routes (/tokens) or the consent page
                        if p is None and (path == "/mcp" or path in ("/turns", "/threads") or path.startswith("/turns/")) \
                                and (grant := await auth.grant(token)):
                            (p, stored), signed_in = grant, True
                    except principals.Paused as exc:     # a live token the owner paused: say so, plainly
                        return await PlainTextResponse(str(exc), 403)(scope, receive, send)
                if p is None and not header and ui_owner(headers):
                    p = principals.OWNER         # the web UI with a live session; a call that names a token
                                                 # stands or falls on that token, never on a cookie beside it
                if p is None and public(scope["method"], path):
                    p, anyone = principals.NOBODY, True    # no right at all: only the UI's files and login
                if p is None:
                    resp = (oauth.challenge(auth, bool(header), scope.get("query_string", b"").decode("latin-1"))
                            if path == "/mcp" else PlainTextResponse("unauthorized: the Bearer token does not match", 401))
                    return await resp(scope, receive, send)
        elif scope["type"] == "http" and (why := _foreign(dict(scope["headers"]))):
            resp = PlainTextResponse(f"forbidden: this engine has no token, so it answers only the apps on its "
                                     f"own machine, not {why}. To reach it from elsewhere, set http.token in "
                                     "~/.ken/config.yaml.", 403)
            return await resp(scope, receive, send)
        if scope["type"] == "http":
            # the owner (every OAuth app, the web app, the chat) is never limited; each other principal is.
            # An anonymous call reaches only the UI's files and /login.
            if not anyone and p.id != principals.OWNER_ID and (wait := wait_for(p.id)):
                resp = PlainTextResponse(f"too many requests: the limit is {rate} HTTP requests a minute "
                                         f"for this token (http.rate_per_minute); retry in {wait}s", 429,
                                         headers={"Retry-After": str(wait)})
                return await resp(scope, receive, send)
            msgs = await capped(scope, receive)
            if msgs is None:
                resp = PlainTextResponse(f"request body too large: the limit is {max_body} bytes "
                                         "(http.max_body_bytes)", 413)
                return await resp(scope, receive, send)
            if msgs[-1]["type"] == "http.disconnect":    # the client left mid-body: no one to answer
                return
            receive = functools.partial(replay, msgs, receive)
        if stored:
            plain = send

            async def send(msg):                 # a stored token is "used" only by a call that worked
                if msg["type"] == "http.response.start" and msg["status"] < 400:
                    await principals.touch_hash(stored)
                await plain(msg)
        tok, ptok, rtok = _CALLER.set(p.channel), _PRINCIPAL.set(p), _READABLE.set(None)
        # the Ken app: its own header, from the owner (a session, the owner's token, or a tokenless loopback
        # engine). Ken Cloud's gateway passes the header on only for the app's own calls.
        atok = _APP.set(scope["type"] == "http" and p.id == principals.OWNER_ID and not signed_in
                        and dict(scope["headers"]).get(b"x-ken-ui") == b"1")
        try:
            await app(scope, receive, send)
        finally:
            _APP.reset(atok)
            _READABLE.reset(rtok)
            _PRINCIPAL.reset(ptok)
            _CALLER.reset(tok)
    return gated


def main() -> None:
    ap = argparse.ArgumentParser(description="Ken's MCP server")
    ap.add_argument("--http", action="store_true",
                    help="serve over HTTP (config http: host/port/token) instead of stdio")
    args = ap.parse_args()
    db.configure()                       # the shared ~/.ken/ken.db, once per process
    asyncio.run(db.init_db())
    if not args.http:
        _PRINCIPAL.set(principals.OWNER)  # stdio on the user's own machine: the owner's own request
        build_server().run("stdio")      # stdio on the user's own machine: the user ceiling
        return
    import uvicorn
    cfg = config.section("http")
    host, port = cfg.get("host", "127.0.0.1"), int(cfg.get("port", 8765))
    tokens = bool(cfg.get("token")) or principals.any_token_sync()
    if not tokens and host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit(f"ken mcp: refusing to bind {host} with no token — anyone who reaches this "
                         "port could act as you. Set http.token in ~/.ken/config.yaml, or `ken token add`.")
    if cfg.get("token") and len(str(cfg["token"])) < 32:   # typed by hand: the web UI's login takes it
        print("ken mcp: warning: http.token is shorter than 32 characters, so it is easy to guess. Make a "
              "new one with: python -c \"import secrets; print(secrets.token_urlsafe(32))\"",
              file=sys.stderr, flush=True)
    print(f"ken mcp listening on {host}:{port}  (token {'ON' if tokens else 'off'}), "
          f"data in {db.db_path().parent}", flush=True)
    # host "*" = every interface, IPv4 AND IPv6 (uvicorn binds both when given no host; a
    # literal "::" is IPv6-only under asyncio). Needed where the network is IPv6-only.
    uvicorn.run(http_app(cfg.get("token"), host, cfg.get("agent_tokens") or {}),
                host=None if host == "*" else host, port=port, log_level="warning")


if __name__ == "__main__":
    main()
