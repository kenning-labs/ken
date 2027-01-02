"""The typed writes, as one module with three callers: the reconciler's tool loop, the
MCP typed tools and the Dreamer's Inbox chat. Each PROPOSES through the gate — the single applier — and returns the TRUE
outcome, so no caller can ever claim a save that was collapsed, carded, or refused.

`CaptureResult.text` is the honest one-line relay for a model or a user; `.outcome` is the
gate's token for code. Card ids are NOT here: the gate stamps every card with the action
that raised it, and the engine attaches `gate.cards_for(action_id)` to the reply.
"""
from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass
from datetime import datetime

from . import db as _db
from . import kinds as _kinds
from .consent import gate
from .contracts import DESCRIBED, NOUN, RELS, VOLATILE, Evidence, Proposal, Provenance
from .memory import store
from .util import (
    GLUE,
    family_words,
    gone,
    local_ms,
    name_twin,
    norm,
    now_ms,
    owner_label,
    slug,
    split_deadline,
    title_of,
    when_label,
)

OUTCOME = {"task": "added to your tasks", "task_exists": "already on your list",
           "applied": "saved", "pending": "not saved yet — a confirmation card is up",
           "collapsed": "already saved — nothing new to add",
           "conflict": "that differs from what I have — I've put up a card to confirm",
           "judge_error": "I hit an error checking that, so I didn't save it",
           "denied": "I can't record that from this source",
           "retired": "forgotten", "absent": "nothing saved under that name",
           VOLATILE: "not saved: this note tells how the thing is today (a count, a version, a list of contents "
                     "or a state). Send it again with only what stays true: what the thing is, why it matters, "
                     "where to look. Or send the facts with tell() and Ken writes the record."}
BATCH = 10                       # ponytail: a guess; the first real sweep sets it
AGENT_FIRST = 5                  # propose_agent: the most first commitments
AGENT_TEXT = 200                 # propose_agent: the longest `why` and first commitment
_DAY = 86_400_000


def _title_of(entry) -> str:
    subject = getattr(entry, "subject", "") or ""
    return subject if subject not in ("", "you") else entry.kind.split(".", 1)[-1].replace("_", " ")
_DATE_ONLY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MAX_SLOT_MINUTES = 24 * 60
_NS = {"preference": "preferences", "preferences": "preferences", "fact": "facts", "facts": "facts",
       "person": "people", "people": "people", "project": "projects", "projects": "projects",
       "asset": "assets", "assets": "assets", "decision": "decisions", "decisions": "decisions"}
_KINDS = "person, project, preference, fact, asset or decision"


def _kinds_list(defined: dict) -> str:
    """The kinds a remember or a forget takes: the built-in ones, then the defined ones (kinds.defined)."""
    return _KINDS + (f"; defined: {', '.join(sorted(d['one'] for d in defined.values()))}" if defined else "")
_ME = {"", "me", "i", "you", "user", "the user", "myself", "self"}


def _iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%dT%H:%M")   # noqa: DTZ006 — local, by design


_TASK_VERBS = frozenset({"complete", "finish", "send", "write", "make", "prepare", "prep", "draft", "review",
                         "update", "check", "call", "book", "plan", "start", "ping", "follow"})


def _parse_at(at) -> tuple[int | None, CaptureResult | None]:
    """A write's `at` (local ISO date or datetime: when the change HAPPENED) -> ms, or the
    `invalid` result that says why nothing changed. Empty = None: the write behaves as before.
    A date alone is the END of that day (the change happened some time in it), and no `at` is
    later than now: a future one would make every later dated write read as stale."""
    s = str(at or "").strip()
    if not s:
        return None, None
    try:
        ms = local_ms(s) + (_DAY - 1000 if _DATE_ONLY.match(s) else 0)
        return min(ms, now_ms()), None
    except (ValueError, TypeError):
        return None, CaptureResult(f"`at` must be a local ISO date or datetime like 2026-03-11T09:30, not "
                                   f"{s[:40]!r}; nothing changed", "invalid")


def _state(t) -> str:
    out = [t.status]
    if t.deadline:
        out.append(f"deadline {_iso(t.deadline)}")
    if t.owner:
        out.append(f"owner {owner_label(t.owner)}")
    return ", ".join(out)


def _twin_in(seen: set, ns: str, name: str) -> str | None:
    """A record already in this batch that IS this one: a name twin (`name_twin`: "Ken" and
    "ken"; for a person also "Lucas" and "Lucas (Tallyhouse)"; never "Ken" and "Ken GTM")."""
    return next((s_name for s_ns, s_name in seen if s_ns == ns and name_twin(ns, name, s_name)), None)


class Proposer:
    """The write path of one turn (conversation, author tag, the action it answers): each write is a gate
    proposal, and the gate is the single applier. capture() is the judged path (add_task, remember_*);
    the task edits (complete, discard, reschedule, assign, link) are fast-track for the user's own agents,
    audited, and carded for WORLD content."""

    def __init__(self, *, conversation_id: str, author: str, action_id: str | None = None) -> None:
        self._cid = conversation_id
        self._author = author
        self.action_id = action_id      # the inbound action this turn answers; cards carry it

    async def capture(self, proposal: Proposal, *, judge=None, message: str = "",
                      details: dict | None = None) -> str:
        """Route a capture proposal through the judge + consent gate. Returns the gate's
        outcome token (the caller relays the TRUE outcome — never a claimed save)."""
        return await gate.apply(proposal, conversation_id=self._cid, author=self._author,
                                judge=judge, message=message, details=details,
                                action_id=self.action_id)

    async def clarify(self, card_id: str, answer: str) -> tuple[str, str]:
        """The caller answers a question Ken held for it (gate.clarify): (outcome, text)."""
        return await gate.clarify(card_id, answer, action_id=self.action_id)

    async def volatile(self, proposal: Proposal, *, judge=None) -> bool:
        """True when the judge says a description tells how the thing is today (gate.volatile). For an item
        of a hydrate batch, which skips the judged path."""
        return await gate.volatile(proposal, judge=judge)

    async def complete(self, task_id: str, *, provenance=None, evidence=None) -> str:
        """Mark a task done, by id — a fast-track, audited edit for the user's own agents;
        WORLD content (an agent token) asks with a "done?" card instead. Returns
        'completed', 'pending' or 'task_absent'."""
        return await gate.apply(
            Proposal(intent="complete", content=task_id, evidence=list(evidence or []),
                     provenance=provenance or Provenance.AGENT_INFERRED),
            conversation_id=self._cid, author=self._author, action_id=self.action_id)

    async def discard(self, task_id: str, reason: str = "", *, provenance=None, evidence=None) -> str:
        """Close a task as dropped (not done), by id, with the reason — a fast-track, audited edit
        for the user's own agents; WORLD content asks with a "Discard?" card. Returns
        'discarded', 'pending' or 'task_absent'."""
        return await gate.apply(
            Proposal(intent="discard", content=task_id, evidence=list(evidence or []),
                     provenance=provenance or Provenance.AGENT_INFERRED, meta={"reason": reason}),
            conversation_id=self._cid, author=self._author, action_id=self.action_id)

    async def reschedule(self, task_id: str, when: int, *, provenance=None, evidence=None) -> str:
        """Re-time a task, by id — a fast-track, audited edit for the user's own agents;
        WORLD content asks with a "Reschedule?" card. Returns 'rescheduled', 'pending'
        or 'task_absent'."""
        return await gate.apply(
            Proposal(intent="reschedule", content=task_id, at=when, evidence=list(evidence or []),
                     provenance=provenance or Provenance.AGENT_INFERRED),
            conversation_id=self._cid, author=self._author, action_id=self.action_id)

    async def assign(self, task_id: str, owner: str | None, *, provenance=None, evidence=None) -> str:
        """Hand a task to `owner` (people.<slug>, a name, or None = the user), by id — fast-track
        and audited for the user's own agents; WORLD content asks with an "Assign?" card. Returns
        'assigned', 'pending' or 'task_absent'."""
        return await gate.apply(
            Proposal(intent="assign", content=task_id, evidence=list(evidence or []),
                     provenance=provenance or Provenance.AGENT_INFERRED, meta={"owner": owner}),
            conversation_id=self._cid, author=self._author, action_id=self.action_id)

    async def link(self, task_id: str, depends_on: str, *, remove: bool = False, provenance=None,
                   evidence=None) -> str:
        """Task `task_id` waits on `depends_on` (or, with remove, no longer does), by id — fast-track
        and audited; WORLD content asks with a "Link tasks?" card. Returns 'linked', 'unlinked',
        'cycle', 'link_absent', 'pending' or 'task_absent'."""
        return await gate.apply(
            Proposal(intent="link_tasks", content=task_id, evidence=list(evidence or []),
                     provenance=provenance or Provenance.AGENT_INFERRED,
                     meta={"depends_on": depends_on, "remove": bool(remove)}),
            conversation_id=self._cid, author=self._author, action_id=self.action_id)


@dataclass
class CaptureResult:
    text: str                 # the honest relay
    outcome: str              # the gate's token ('task' | 'pending' | 'collapsed' | …)

    def __str__(self) -> str:
        return self.text


class Captures:
    """Bound to one turn: a context (its proposer and its clock), the judge, the message that
    is the evidence, and the provenance the caller may write with (already clamped to
    its token's ceiling by the engine). `durable`: the caller is a typed MCP write, so the note of a
    person, a project or an asset (DESCRIBED) is checked: it must say what stays true, not how the thing
    is today. Ken's own model turns (the reader of `tell`, the Dreamer's chat) leave it off."""

    def __init__(self, ctx, *, judge=None, message: str = "", evidence: list | None = None,
                 provenance: Provenance | None = None, parse_when=None, rels: tuple = RELS,
                 durable: bool = False) -> None:
        self.ctx = ctx
        self.judge = judge
        self.message = message
        self.evidence = evidence if evidence is not None else [Evidence(ref=message, source="user")]
        self.provenance = provenance
        self._parse_when = parse_when
        self.rels = rels                     # the link rels this caller may write (the reconciler: no `affects` yet)
        self.durable = durable

    def _may(self, kind: str | None) -> CaptureResult | None:
        """None when the caller may propose this kind (None = every kind, a batch); else the refusal.
        Ken's own passes (no principal) may propose anything."""
        from .principals import allowed
        p = getattr(self.ctx, "principal", None)
        if p is None or allowed(p, f"propose:{kind}" if kind else "propose"):
            return None
        return CaptureResult(f"this caller may not propose {kind or 'every kind'}", "forbidden")

    def _reads_all(self) -> bool:
        """The caller may read every kind (plain `read`), or it is Ken's own pass."""
        from .principals import allowed
        p = getattr(self.ctx, "principal", None)
        return p is None or allowed(p, "read")

    def _prov(self, default: Provenance) -> Provenance:
        return self.provenance or default

    def _meta(self) -> dict:
        # a write made while reporting on a task carries the task id, so its card can be
        # found from get_context(task).questions_for_user
        tid = getattr(self.ctx, "task_id", "")
        return {"task_id": tid} if tid else {}

    async def _propose(self, intent: str, content: str, at: int | None = None,
                       details: dict | None = None, meta: dict | None = None, durable: bool = False) -> str:
        return await self.ctx.propose.capture(
            Proposal(intent=intent, content=content, at=at, evidence=self.evidence,
                     provenance=self._prov(Provenance.AGENT_INFERRED), meta={**self._meta(), **(meta or {})},
                     durable=durable),
            judge=self.judge, message=self.message, details=details)

    # ── tasks ──────────────────────────────────────────────────────────────

    async def _stale(self, task: str, at: int | None, *, exact: bool = False):
        """A late, old write never wins: the `stale` result when the task it names (open first,
        else any status, so a done task is found too) changed AFTER `at`. None = go ahead.
        `exact`: match only the whole text (add_task, which never edits a task by a part of it)."""
        if at is None:
            return None
        q = norm(str(task))
        hits = [] if exact else await self._match_open(task)
        if len(hits) > 1:
            return None                               # several match: the ambiguity reply says so, not stale
        if not hits:
            found = [t for t in [await store.task_by_id(str(task).strip())] if t] or await store.find_tasks(str(task), limit=50)
            hits = [t for t in found if norm(t.text) == q or t.id == str(task).strip()] \
                or ([] if exact else [t for t in found if q and q in norm(t.text)][:2])
            hits = hits if len(hits) == 1 else []
        newer = sorted((t for t in hits if (t.changed_at or 0) > at), key=lambda t: -t.changed_at)
        if not newer:
            return None
        t = newer[0]
        await _db.audit("stale", t.id, f"write at {_iso(at)} older than the change at {_iso(t.changed_at)}")
        return CaptureResult(f"stale: '{t.text}' changed later ({_iso(t.changed_at)}) than this update "
                             f"({_iso(at)}), so nothing changed — it stays {_state(t)}", "stale")

    async def _owner(self, name: str) -> tuple[str | None, str]:
        """An owner NAME -> (what to store, what to say). The user (empty, 'me') is None. A person
        Ken holds is their record's kind (the exact slug, else the one name twin, as links resolve);
        else a principal's id ('coder', an agent that executes it) is principal:<id>; anyone else is
        the name as given, and the reply says so — a task can be someone's before that person is saved."""
        name = " ".join(str(name or "").split())[:80]
        if name.lower() in _ME:
            return None, ""
        if name.startswith("principal:"):          # a caller that executes it (an agent): by its principal id
            from .principals import OWNER_ID, resolve
            pid = name[len("principal:"):]
            if pid == OWNER_ID:
                return None, ""
            if await resolve(pid) is not None:
                return name, ""
            return pid, f" — Ken has no principal '{pid}', so the owner is the name as given"
        people = await store.get_structured("people" + ".")
        kind = f"people.{slug(name)}"
        if any(e.kind == kind for e in people):
            return kind, ""
        twins = [e for e in people if _twin_in({("people", _title_of(e))}, "people", name)]
        if len(twins) == 1:
            return twins[0].kind, ""
        from .principals import OWNER_ID, resolve
        # an agent's name only when NO person Ken holds fits it (two twins stay the name as given)
        if not twins and (p := await resolve(name.lower())) is not None:
            return (None, "") if p.id == OWNER_ID else (f"principal:{p.id}", "")
        return name, f" — Ken has no person '{name}', so the owner is the name as given"

    def _said(self) -> datetime:
        """When the message was said (a dated tell), else now: what relative dates resolve from."""
        at = getattr(self.ctx, "said_at", None) or self.ctx.now
        return datetime.fromtimestamp(at / 1000)   # noqa: DTZ006 — local, by design

    def _due(self, when: str) -> int | None:
        """A due time from the model. A date alone, or exactly midnight, is a DAY, not a
        moment: it becomes 09:00 that day, so a nudge lands in the morning, never at 00:00."""
        at = self._parse_when(when) if (when and self._parse_when) else None
        if at is None:
            return None
        local = datetime.fromtimestamp(at / 1000)   # noqa: DTZ006 — local, by design
        if _DATE_ONLY.match(when.strip()) or (local.hour, local.minute, local.second) == (0, 0, 0):
            at = int(local.replace(hour=9, minute=0, second=0, microsecond=0).timestamp() * 1000)
        return at

    async def _project(self, name: str) -> tuple[str | None, str]:
        """A project NAME -> (its kind, what to say when it is none). The exact slug, else the ONE
        project whose title holds every distinctive word of the name ('Recipes' -> 'crumbly
        project recipes in app'). Glue, family and generic words ('for', 'crumbly', 'project')
        name nothing. No match, or more than one: no project, and the reply says so — a task
        never invents a project and never guesses between two."""
        name = str(name or "").strip()
        if not name:
            return None, ""
        kinds = [e.kind for e in await store.get_structured("projects" + ".")]
        if f"projects.{slug(name)}" in kinds:
            return f"projects.{slug(name)}", ""
        skip = GLUE | family_words([title_of(k) for k in kinds]) | {"project", "projects"}
        want = {w for w in slug(name).split("_") if len(w) > 2 and w not in skip}
        hits = [k for k in kinds if want and want <= set(title_of(k).split())]
        if len(hits) == 1:
            return hits[0], ""
        return None, (f" — '{name}' fits more than one project, so none was set" if hits
                      else f" — Ken has no project '{name}', so none was set")

    # ponytail: `when` is the old name of `deadline`; drop the alias once every agent and
    # client sends `deadline` (the reconciler's own tool schema and older clients).
    async def add_task(self, text: str, deadline: str = "", project: str = "", when: str = "",
                       owner: str = "", at: str = "") -> CaptureResult:
        if no := self._may("tasks"):
            return no
        # the text carries no deadline phrase: the date lives in the field. An explicit deadline
        # wins; a phrase in the text fills an empty one, resolved from when the message was said.
        at_ms, bad = _parse_at(at)
        if bad:
            return bad
        text, in_text = split_deadline(str(text), self._said())
        if stale := await self._stale(text, at_ms, exact=True):
            return stale                              # e.g. done since: an older "still open" never reopens it
        deadline = deadline or when or in_text or ""
        when = ""
        kind, said = await self._project(project)
        who, owner_note = await self._owner(owner)
        details: dict = {}
        with _db.at(at_ms):
            r = await self._add_task(text, deadline or when, kind, details, owner=who)
        if r.outcome not in ("task", "task_exists", "pending"):
            return r                                  # collapsed or refused: no claim about a project
        if who and r.outcome == "task_exists":
            held = next((t.owner for t in await store.open_tasks() if norm(t.text) == norm(text)), who)
            owner_note = owner_note if held == who else " — it keeps the owner it already has"
        if owner_note:
            r = CaptureResult(r.text + owner_note, r.outcome)
        if kind:
            # say what is TRUE of what was stored: an existing task, or an open card, keeps the project it has
            if r.outcome == "pending":
                held = details.get("project")
            else:
                held = next((t.project for t in await store.open_tasks() if norm(t.text) == norm(text)), None)
            said = f" — project: {title_of(kind)}" if held == kind else " — it keeps the project it already has"
        return CaptureResult(r.text + said, r.outcome) if said else r

    async def _add_task(self, text: str, when: str, kind: str | None, details: dict,
                        owner: str | None = None) -> CaptureResult:
        now = self.ctx.now
        at = self._due(when)
        # a resolved time already in the past is NOT stored as the deadline; say so honestly below.
        past = at is not None and gone(at, now)
        meta = {k: v for k, v in (("project", kind), ("owner", owner)) if v}
        out = await self._propose("task", text, None if past else at, details, meta=meta or None)
        if out == "collapsed":
            # a duplicate — folded onto an existing task. Anchor the read-back on the
            # SURVIVING task the gate named (its id), not on norm(text): a fuzzy collapse
            # folds onto a differently-worded task. Report its ACTUAL time.
            target = next((t for t in await store.open_tasks()
                           if t.id == details.get("target_id")), None)
            stored = target.deadline if target else None
            if stored and at is not None and not past and at != stored:
                return CaptureResult(f"already on your list — I kept the existing {when_label(stored, now)}", out)
            if stored:
                return CaptureResult(f"already on your list — scheduled for {when_label(stored, now)}", out)
            return CaptureResult("already on your list — nothing new to add", out)
        if out not in ("task", "task_exists"):
            return CaptureResult(OUTCOME.get(out, "couldn't save that"), out)
        match = next((t for t in await store.open_tasks() if norm(t.text) == norm(text)), None)
        stored = match.deadline if match else None
        verb = "added to your tasks" if out == "task" else "already on your list"
        if stored:
            return CaptureResult(f"{verb} — scheduled for {when_label(stored, now)}", out)
        if past:
            return CaptureResult(f"{verb} — but that time has already passed, so it has no time set", out)
        if when:
            return CaptureResult(f"{verb} — I couldn't read that time, so it has no time set", out)
        return CaptureResult(verb, out)

    async def _match_open(self, task: str) -> list:
        # match by TEXT against the LIVE open tasks: exact norm first, else the phrase is a
        # distinctive part of the task text ("briefcase" -> "order a new briefcase"), never
        # the reverse (a short task text matches too many unrelated queries).
        # An id (from `tasks`) wins over any text match: it names exactly one task.
        q = norm(str(task))
        open_now = await store.open_tasks()
        return [t for t in open_now if t.id == str(task).strip()] or [t for t in open_now if norm(t.text) == q] or [t for t in open_now if q and q in norm(t.text)]

    async def _one_open(self, task: str):
        """The single open task a text or id names, or the CaptureResult that says why not."""
        hits = await self._match_open(task)
        if not hits:
            return None, CaptureResult("no open task matches that", "task_absent")
        if len(hits) > 1:
            return None, CaptureResult("several match (" + "; ".join(t.text for t in hits) + ") — which one?", "ambiguous")
        return hits[0], None

    async def _guard(self, task: str, at: str):
        """`at` parsed and the stale check run: (at ms, None) to go ahead, else (None, the result)."""
        at_ms, bad = _parse_at(at)
        return (None, bad) if bad else (at_ms, await self._stale(task, at_ms))

    async def complete_task(self, task: str, at: str = "") -> CaptureResult:
        if no := self._may("tasks"):
            return no
        at_ms, stop = await self._guard(task, at)
        if stop:
            return stop
        hit, miss = await self._one_open(task)
        if miss:
            return miss
        with _db.at(at_ms):
            out = await self.ctx.propose.complete(hit.id, provenance=self.provenance, evidence=self.evidence)
        if out == "pending":
            return CaptureResult("not marked yet — a done? card is up", out)
        return CaptureResult("marked done" if out == "completed" else "already gone", out)

    async def discard_task(self, task: str, reason: str = "", at: str = "") -> CaptureResult:
        if no := self._may("tasks"):
            return no
        at_ms, stop = await self._guard(task, at)
        if stop:
            return stop
        hit, miss = await self._one_open(task)
        if miss:
            return miss
        with _db.at(at_ms):
            out = await self.ctx.propose.discard(hit.id, reason, provenance=self.provenance, evidence=self.evidence)
        if out == "pending":
            return CaptureResult("not discarded yet — a discard? card is up", out)
        return CaptureResult("discarded, not counted as done" if out == "discarded" else "already gone", out)

    async def reschedule_task(self, task: str, deadline: str = "", when: str = "", at: str = "") -> CaptureResult:
        if no := self._may("tasks"):
            return no
        at_ms, stop = await self._guard(task, at)
        if stop:
            return stop
        at = self._due(deadline or when)                    # `when`: the deprecated alias (see add_task)
        if at is None:
            return CaptureResult("I couldn't read that time, so I didn't move it", "reschedule_invalid")
        if gone(at, self.ctx.now):
            return CaptureResult("that time has already passed, so I didn't set it", "reschedule_invalid")
        hit, miss = await self._one_open(task)
        if miss:
            return miss
        with _db.at(at_ms):
            out = await self.ctx.propose.reschedule(hit.id, at, provenance=self.provenance, evidence=self.evidence)
        if out == "pending":
            return CaptureResult("not moved yet — a reschedule card is up", out)
        if out == "rescheduled":
            return CaptureResult(f"moved '{hit.text}' to {when_label(at, self.ctx.now)}", out)
        return CaptureResult("that task is no longer open", out)

    async def schedule_task(self, task: str, start: str = "", minutes=None, at: str = "") -> CaptureResult:
        """Set when the user works on a task: `start` (local ISO datetime) for `minutes`; an
        empty start clears it. A planning act: applied at once, no card. No default duration:
        minutes is always given. A slot the user set by hand is held: until it ends, only the
        user moves or clears it (an agent's write is refused with slot_held)."""
        if no := self._may("tasks"):
            return no
        _, stop = await self._guard(task, at)
        if stop:
            return stop
        hit, miss = await self._one_open(task)
        if miss:
            return miss
        by_user = self.provenance in (Provenance.USER_STATED, Provenance.USER_INSTRUCTED)
        if (not by_user and hit.slot_by == "user" and hit.slot_start and hit.slot_minutes
                and hit.slot_start + hit.slot_minutes * 60_000 > self.ctx.now):
            return CaptureResult(f"the user set the slot on '{hit.text}' by hand; it stays as it is", "slot_held")
        if not str(start or "").strip():
            await store.set_slot(hit.id, None, None)
            return CaptureResult(f"cleared the slot on '{hit.text}'", "slot_cleared")
        try:
            mins = int(minutes)
            if isinstance(minutes, bool) or mins != float(minutes):
                raise ValueError
        except (TypeError, ValueError):
            mins = 0
        if not 0 < mins <= MAX_SLOT_MINUTES:
            return CaptureResult(f"minutes is required: how long the work takes, a whole number 1..{MAX_SLOT_MINUTES}",
                                 "slot_invalid")
        at = self._parse_when(start) if self._parse_when else None
        if at is None or _DATE_ONLY.match(str(start).strip()):
            return CaptureResult("start must be a local ISO 8601 datetime like 2026-10-20T14:00", "slot_invalid")
        await store.set_slot(hit.id, at, mins, "user" if by_user else "agent")
        return CaptureResult(f"'{hit.text}' slotted {when_label(at, self.ctx.now)} for {mins} min", "slotted")

    async def assign_task(self, task: str, owner: str = "", at: str = "") -> CaptureResult:
        """Hand an open task to a person (or back to the user: empty or 'me')."""
        if no := self._may("tasks"):
            return no
        at_ms, stop = await self._guard(task, at)
        if stop:
            return stop
        hit, miss = await self._one_open(task)
        if miss:
            return miss
        who, note = await self._owner(owner)
        with _db.at(at_ms):
            out = await self.ctx.propose.assign(hit.id, who, provenance=self.provenance, evidence=self.evidence)
        if out == "pending":
            return CaptureResult("not assigned yet — an assign? card is up", out)
        if out != "assigned":
            return CaptureResult("that task is no longer open", out)
        note += await self._owner_notes(hit.text, who)
        return CaptureResult(f"'{hit.text}' is now owned by {owner_label(who)}{note}" if who
                             else f"'{hit.text}' is yours again{note}", out)

    async def _owner_notes(self, text: str, who: str | None) -> str:
        """Person notes that still say someone else owns this task ('Omar owns the release
        notes' after it went to Nora): named in the reply so the caller updates them. The same
        fact in a task field and a note must not disagree silently."""
        words = {w for w in slug(text).split("_") if len(w) > 3 and w not in GLUE | _TASK_VERBS}
        if not words:
            return ""
        stale = [e for e in await store.get_structured("people" + ".") if e.kind != who
                 and "own" in norm(e.content) and len(words & set(slug(e.content).split("_"))) >= min(2, len(words))]
        return "".join(f" — Ken's note on {title_of(e.kind)} still says: \u201c{e.content[:160]}\u201d; "
                       f"update it with remember if that changed" for e in stale[:3])

    async def link_tasks(self, task: str, depends_on: str = "", remove: bool = False, at: str = "") -> CaptureResult:
        """`task` waits on `depends_on` (both an id or a text); `remove` drops that dependency."""
        if no := self._may("tasks"):
            return no
        _, stop = await self._guard(task, at)
        if stop:
            return stop
        hit, miss = await self._one_open(task)
        if miss:
            return miss
        if remove:                                     # the dependency is one this task has, any status
            have = (await store.deps_map()).get(hit.id, [])
            q, key = norm(str(depends_on)), str(depends_on).strip()
            deps = [d for d in have if d["id"] == key] or [d for d in have if norm(d["text"]) == q] \
                or [d for d in have if q and q in norm(d["text"])]
            if len(deps) != 1:
                return CaptureResult(f"'{hit.text}' does not wait on that" if not deps else
                                     "several match (" + "; ".join(d["text"] for d in deps) + ") — which one?",
                                     "link_absent" if not deps else "ambiguous")
            dep_id, dep_text = deps[0]["id"], deps[0]["text"]
        else:
            dep, miss = await self._one_open(depends_on)
            if miss:
                return CaptureResult("the task it waits on: " + miss.text, miss.outcome)
            dep_id, dep_text = dep.id, dep.text
            if dep_id == hit.id or await store.depends_on_path(dep_id, hit.id):
                return CaptureResult(f"refused: '{dep_text}' already waits on '{hit.text}' (or is it), "
                                     "so this would make a cycle", "cycle")
        out = await self.ctx.propose.link(hit.id, dep_id, remove=remove, provenance=self.provenance,
                                          evidence=self.evidence)
        return CaptureResult({"pending": "not linked yet — a link tasks? card is up",
                              "linked": f"'{hit.text}' now waits on '{dep_text}'",
                              "unlinked": f"'{hit.text}' no longer waits on '{dep_text}'",
                              "cycle": "refused: that would make a cycle",
                              "link_absent": f"'{hit.text}' does not wait on that"}.get(out, "that task is no longer open"), out)

    # ── events ─────────────────────────────────────────────────────────────

    async def log_event(self, text: str, when: str = "", until: str = "", at: str = "") -> CaptureResult:
        """`until` = when this stops mattering (local ISO 8601): after it the event is hidden
        from context and search, never deleted. A date-only `until` means the END of that
        day. An unreadable or already-past `until` is dropped and said, never silently."""
        if no := self._may("events"):
            return no
        said, bad = _parse_at(at)                           # `at` = when it was reported; `when` = when it happened
        if bad:
            return bad
        parse = self._parse_when or (lambda _s: None)
        at = parse(when) if when else None
        if at is None:                                       # no time: when it was reported or said, else now
            at = said if said is not None else getattr(self.ctx, "said_at", None)
        exp = parse(until) if until else None
        if exp is not None and _DATE_ONLY.match(until.strip()):
            exp += _DAY - 1000                                               # 23:59:59 local
        notes = []
        if when and at is None:
            notes.append("I couldn't read that time, so I set it to just now")
        if until and exp is None:
            notes.append("I couldn't read the `until` time, so it never expires")
        elif exp is not None and exp < self.ctx.now:
            notes.append("that `until` has already passed, so I logged it without one")
            exp = None
        out = await self._propose("event", text, at, meta={"until": exp} if exp else None)
        if out == "event":
            return CaptureResult("logged that" + (" — " + "; ".join(notes) if notes else ""), out)
        if out == "collapsed":
            return CaptureResult("already logged that — nothing new to add", out)
        return CaptureResult(OUTCOME.get(out, "couldn't log that"), out)

    # ── beliefs ────────────────────────────────────────────────────────────

    async def _resolve_links(self, links, batch: set | None = None, cache: dict | None = None) -> tuple[list[dict], list[str]]:
        """Turn [{kind, name, rel}] into [{dst, rel, name}] against records that exist (or sit
        on the same batch card). The name shown is the RESOLVED record's title, so a fuzzy
        match is visible before the Yes. An unknown target or rel is dropped and SAID — never
        a dangling link."""
        out, notes = [], []
        cache = cache if cache is not None else {}
        for lk in links or []:
            lk = lk if isinstance(lk, dict) else {}
            kind, name, rel = (str(lk.get(k) or "").strip() for k in ("kind", "name", "rel"))
            ns = _NS.get(kind.lower())
            if ns is None or not name or rel not in self.rels:
                notes.append(f"link to '{name or '?'}' dropped: needs kind ({_KINDS}), name, rel ({', '.join(self.rels)})")
                continue
            target = f"{ns}.{slug(name)}"
            if ns not in cache:
                cache[ns] = await store.get_structured(ns + ".")
            existing = cache[ns]
            hit = next((e for e in existing if e.kind == target), None)
            if hit is None:                              # a name twin of exactly one existing record
                twins = [e for e in existing if _twin_in({(ns, _title_of(e))}, ns, name)]
                hit = twins[0] if len(twins) == 1 else None
            if hit is not None:
                out.append({"dst": hit.kind, "rel": rel, "name": _title_of(hit)})
            elif batch is not None and (ns, slug(name)) in batch:
                out.append({"dst": target, "rel": rel, "name": name})
            else:
                notes.append(f"link to '{name}' dropped: no such {NOUN.get(ns, ns)} yet — remember it first")
        return out, notes

    async def remember(self, kind: str, name: str, note: str = "", links=None, url: str = "", at: str = "",
                       fields=None) -> CaptureResult:
        """kind: preference, fact, person, project, asset, decision, or a kind an agent defined (define_kind).
        A new record in the user's own words is saved at once; a change to one, or an agent's words, is a
        confirm card. `name` is the topic or the entity; `note` is the COMPLETE statement to store. `links` =
        [{kind, name, rel}] to records that exist; `url` for an asset. A defined kind takes `fields` instead
        (the fields to set, null clears one), merged onto the record's own; the gate checks them."""
        ns, defined = _NS.get(str(kind).lower().strip()), {}
        if ns is None:
            defined = await _kinds.defined()
            ns = _kinds.ns_of(kind, defined)
        if ns is None:
            return CaptureResult(f"unknown kind {kind!r}: use {_kinds_list(defined if self._reads_all() else {})}", "invalid")
        if no := self._may(ns):
            return no
        if ns in defined:
            if str(note or "").strip() or links or url:
                return CaptureResult(f"a {defined[ns]['one']} takes `fields` only, no note, links or url", "invalid")
        elif fields:
            return CaptureResult(f"`fields` are for a defined kind; a {kind} takes a note", "invalid")
        kind_id = f"{ns}.{slug(name)}"
        had = next((e for e in await store.get_structured(ns + ".") if e.kind == kind_id), None)
        at_ms, bad = _parse_at(at)
        if bad:
            return bad
        if stale := await self._stale_record(had, at_ms):
            return stale
        if ns in defined:
            return await self._remember_fields(kind_id, had, fields, at_ms, defined[ns])
        resolved, notes = await self._resolve_links(links)
        meta = {"links": resolved} if resolved else {}
        if url:
            meta["url"] = str(url).strip()
        with _db.at(at_ms):
            out = await self._propose(f"structured:{kind_id}", note, meta=meta or None,
                                      durable=self.durable and ns in DESCRIBED)
        if out == VOLATILE:                           # nothing was saved: only what to do, no word on the links
            return CaptureResult(OUTCOME[VOLATILE], out)
        if out == "collapsed" and resolved:
            notes.insert(0, f"{len(resolved)} link(s) saved onto the existing record")
        tail = (" — " + "; ".join(notes)) if notes else ""
        if out == "applied" and had is not None and norm(had.content) != norm(note):
            # a fast-track write onto an existing key REPLACES it: say so, never "saved"
            return CaptureResult(f"saved — this replaced your earlier note on '{name}' (the old one is kept in its history){tail}", out)
        return CaptureResult(OUTCOME.get(out, "couldn't save that") + tail, out)

    async def _stale_record(self, had, at: int | None):
        """A late, old write never replaces a record that was updated after it was said."""
        if at is None or had is None or not had.updated_at or had.updated_at <= at:
            return None
        await _db.audit("stale", had.kind, f"write at {_iso(at)} older than the update at {_iso(had.updated_at)}")
        return CaptureResult(f"stale: '{_title_of(had)}' was updated later ({_iso(had.updated_at)}) than this "
                             f"({_iso(at)}), so nothing changed — it stays: {had.content}", "stale")

    async def _remember_fields(self, kind_id: str, had, fields, at_ms: int | None, kind: dict) -> CaptureResult:
        """A record of a defined kind: the given fields merged onto the stored ones (null clears one), as the
        JSON the gate checks against the definition. A stored field the kind no longer has leaves on this write
        (its history keeps it). A refusal says why, in field words only."""
        if isinstance(fields, str):
            try:
                fields = json.loads(fields)
            except ValueError:
                fields = None
        if not isinstance(fields, dict) or not fields:
            return CaptureResult("fields must be a JSON object of the fields to set (null clears one)", "invalid")
        try:
            held = json.loads(had.content) if had else {}
        except ValueError:
            held = {}
        held = {k: v for k, v in held.items() if k in kind["fields"]} if isinstance(held, dict) else {}
        merged = {k: v for k, v in {**held, **fields}.items() if v is not None}
        details: dict = {}
        blind = _kinds.BLIND.set(not self._reads_all())
        try:
            with _db.at(at_ms):
                out = await self._propose(f"structured:{kind_id}", json.dumps(merged, ensure_ascii=False, sort_keys=True),
                                          details=details)
        finally:
            _kinds.BLIND.reset(blind)
        if out == "invalid":
            return CaptureResult(f"refused: {details.get('error')}; nothing changed", out)
        return CaptureResult(OUTCOME.get(out, "couldn't save that"), out)

    async def define_kind(self, name: str, fields=None, description: str = "", plural: str = "") -> CaptureResult:
        """Propose a record kind, or a change to one (the same name again). Always a card, whoever asks: a kind
        changes what agents may write, so it exists only on the owner's yes. `name` = the noun (idea),
        `plural` = its namespace (default name + 's'), `fields` = {field: {type, required?, values?, to?}}."""
        if no := self._may(None):                  # a kind is a namespace: only a caller that may propose every kind
            return no
        if isinstance(fields, str):
            try:
                fields = json.loads(fields)
            except ValueError:
                return CaptureResult("fields must be a JSON object {field: {type, required?, values?, to?}}", "invalid")
        one = str(name or "").strip().lower()
        plural = str(plural or "").strip().lower() or one + "s"
        content = json.dumps({"one": one, "description": str(description or ""), "fields": fields}, ensure_ascii=False)
        details: dict = {}
        out = await self.ctx.propose.capture(
            Proposal(intent=f"structured:kinds.{plural}", content=content, evidence=self.evidence, meta=self._meta() or None,
                     provenance=Provenance.WORLD if self.provenance is Provenance.WORLD else Provenance.AGENT_INFERRED),
            judge=None, message=self.message, details=details)
        if out == "invalid":
            return CaptureResult(f"refused: {details.get('error')}; nothing changed", out)
        return CaptureResult({"pending": f"not defined yet — a card asks the owner to approve the kind '{one}'",
                              "collapsed": f"the kind '{one}' is already defined like this — nothing to change"}
                             .get(out, OUTCOME.get(out, "couldn't propose that")), out)

    async def clarify(self, card_id: str, answer: str) -> CaptureResult:
        """Answer a question Ken held for this caller (ask-back): an identity card (same | different | unknown) or
        a conflict (new | old | unknown). What the owner must still approve stays a card."""
        out, text = await self.ctx.propose.clarify(str(card_id or "").strip(), str(answer or ""))
        return CaptureResult(text, out)

    async def propose_agent(self, name: str, rights=None, why: str = "", platform: str = "", commitments=None) -> CaptureResult:
        """Propose a new agent: a principal with its own name, `rights` and `platform`, and up to AGENT_FIRST first
        commitments. Always a card, whoever asks: a trust setting never applies it. Each right must be one the caller
        holds (principals.lacking). On the owner's yes the gate makes it with no token; the caller takes the token
        once with claim_agent. A refusal says why, and no card is made."""
        from . import principals as _p
        p = getattr(self.ctx, "principal", None)
        name = str(name or "").strip()
        why = " ".join(str(why or "").split())
        platform = " ".join(str(platform or "").split())
        rights = rights if isinstance(rights, list) and all(isinstance(r, str) for r in rights) else None
        commitments = [] if commitments is None else commitments
        texts = ([" ".join(t.split()) for t in commitments]
                 if isinstance(commitments, list) and all(isinstance(t, str) for t in commitments) else None)

        def no(what: str, outcome: str = "invalid") -> CaptureResult:
            return CaptureResult(f"refused: {what}; no card was made", outcome)
        if not _p._NAME.match(name):
            return no("a name is 1-40 characters: a-z, 0-9 and '-', starting with a letter or digit")
        if not rights:
            return no("rights: a list of at least one right")
        if unknown := [r for r in rights if not _p.valid_right(r)]:
            return no(f"unknown right(s): {', '.join(unknown)}")
        if not why or len(why) > AGENT_TEXT:
            return no(f"why: one short sentence, 1-{AGENT_TEXT} characters")
        if len(platform) > 40:
            return no("platform: up to 40 characters")
        if texts is None or len(texts) > AGENT_FIRST or not all(0 < len(t) <= AGENT_TEXT for t in texts):
            return no(f"commitments: a list of up to {AGENT_FIRST} short texts, each 1-{AGENT_TEXT} characters")
        if p is None or p.id == _p.NOBODY.id:
            return no("only a caller with a token proposes an agent", "forbidden")
        if lack := _p.lacking(p, rights):
            return no(f"you may not give rights you do not hold: {', '.join(lack)}", "forbidden")
        if await _p.is_paused(p.id):
            return no("the owner paused you", "forbidden")
        if await _p.taken(name):
            return no(f"the name '{name}' is in use; choose another")
        details: dict = {}
        out = await self.ctx.propose.capture(
            Proposal(intent=f"agent:{name}", content=f"Add the agent {name}?", evidence=self.evidence,
                     meta={"name": name, "rights": sorted(set(rights)), "platform": platform, "why": why,
                           "commitments": texts},
                     provenance=Provenance.WORLD if self.provenance is Provenance.WORLD else Provenance.AGENT_INFERRED),
            judge=None, message=self.message, details=details)
        if out == "invalid":
            return no(str(details.get("error")))
        then = ("make its token in the Ken app: Agents, the agent, Make its token" if p.id == _p.OWNER_ID
                else "call claim_agent(card_id) once to take its token")
        return CaptureResult({"pending": f"not made yet: a card asks the owner to add the agent '{name}'. After a yes, "
                                         + then}
                             .get(out, OUTCOME.get(out, "couldn't propose that")), out)

    async def save_kind(self, plural: str, name: str, fields=None, description: str = "") -> CaptureResult:
        """The owner's own kind (the Ledger's form, PUT /kinds/<plural>): a new kind or a change to a defined one,
        saved at once with no card after define_kind's check. A refusal is the bare reason. Only the owner: an
        agent's kind is always a card. A built-in kind's name is reserved, so a built-in kind never changes."""
        from .principals import OWNER_ID
        if getattr(getattr(self.ctx, "principal", None), "id", None) != OWNER_ID:
            return CaptureResult("only the owner saves a kind at once; an agent proposes one with define_kind", "forbidden")
        one = str(name or "").strip().lower()
        content = json.dumps({"one": one, "description": str(description or ""), "fields": fields}, ensure_ascii=False)
        details: dict = {}
        out = await self.ctx.propose.capture(
            Proposal(intent=f"structured:kinds.{str(plural or '').strip().lower()}", content=content,
                     evidence=self.evidence, provenance=Provenance.USER_INSTRUCTED),
            judge=None, message=self.message, details=details)
        if out == "invalid":
            return CaptureResult(str(details.get("error") or "not a kind"), out)
        return CaptureResult({"applied": f"saved the kind '{one}'", "collapsed": f"the kind '{one}' is already like this"}
                             .get(out, OUTCOME.get(out, "couldn't save that")), out)

    async def forget(self, kind: str, name: str, at: str = "") -> CaptureResult:
        if str(kind).lower().strip() in ("kind", "kinds"):
            return CaptureResult("a kind stays once defined: call define_kind with the same name to change it", "invalid")
        ns, defined = _NS.get(str(kind).lower().strip()), {}
        if ns is None:
            defined = await _kinds.defined()
            ns = _kinds.ns_of(kind, defined)
        if ns is None:
            return CaptureResult(f"unknown kind {kind!r}: use {_kinds_list(defined if self._reads_all() else {})}", "invalid")
        if no := self._may(ns):
            return no
        at_ms, bad = _parse_at(at)
        if bad:
            return bad
        had = next((e for e in await store.get_structured(ns + ".") if e.kind == f"{ns}.{slug(name)}"), None)
        if stale := await self._stale_record(had, at_ms):
            return stale
        with _db.at(at_ms):
            out = await self.ctx.propose.capture(
                Proposal(intent=f"retire:{ns}.{slug(name)}", content=f"forget {name}",
                         evidence=self.evidence, provenance=self._prov(Provenance.AGENT_INFERRED)),
                judge=None, message=self.message)
        return CaptureResult(OUTCOME.get(out, "couldn't forget that"), out)

    # ── hydrate: a batch of records into a fresh world ─────────────────────

    async def hydrate(self, items: list) -> CaptureResult:
        """Up to BATCH `{kind, name, note}` records from a sweep. An item bound for an EMPTY
        namespace has nothing to collapse onto, so it skips the judge and joins ONE batch
        card (keep, edit or drop per item on decide). An item bound for a namespace that
        already holds records is judged one by one, exactly like `remember`. A typed caller's
        note on a person, a project or an asset is checked in both cases: one that tells how
        the thing is today is left out, and its line says so."""
        if no := self._may(None):                  # a batch of every kind
            return no
        if not isinstance(items, list) or not items:
            return CaptureResult("hydrate needs a list of {kind, name, note} items", "invalid")
        if len(items) > BATCH:
            return CaptureResult(f"at most {BATCH} items per call — send the rest in another call", "invalid")
        # ponytail: one query per namespace (four) — the slice reader has no all-namespaces read
        filled = {ns for ns in set(_NS.values()) if await store.get_structured(ns + ".")}
        batch, lines, outcomes, seen = [], [], [], set()
        cache: dict = {}
        for it in items:
            it = it if isinstance(it, dict) else {}
            kind, name, note = (str(it.get(k) or "").strip() for k in ("kind", "name", "note"))
            ns = _NS.get(kind.lower())
            if ns is None or not name or not note:
                lines.append(f"- {name or '?'}: skipped — needs kind ({_KINDS}), name, note")
                outcomes.append("invalid")
                continue
            twin = _twin_in(seen, ns, name)
            if twin is not None:                         # two rows for one record: the first wins
                lines.append(f"- {name}: same as '{twin}' in this batch, skipped — send it with remember after")
                outcomes.append("invalid")
                continue
            seen.add((ns, name))
            if ns in filled:
                r = await self.remember(kind, name, note, links=it.get("links"), url=str(it.get("url") or ""))
                outcomes.append(r.outcome)
                lines.append(f"- {name}: {r.text}")
            else:
                item = {"kind": ns, "name": name, "note": note, "_links": it.get("links")}
                if it.get("url"):
                    item["url"] = str(it["url"]).strip()
                batch.append(item)
        # a batch item skips the gate's judge, so each description gets the one question here.
        # ponytail: one judge call per item, side by side; one request for the batch if a sweep gets slow or costly
        if self.durable:
            asked = [i for i in batch if i["kind"] in DESCRIBED]
            said = await asyncio.gather(*(self.ctx.propose.volatile(
                Proposal(intent=f"structured:{i['kind']}.{slug(i['name'])}", content=i["note"], durable=True),
                judge=self.judge) for i in asked))
            for item in (i for i, no in zip(asked, said, strict=True) if no):
                batch.remove(item)
                lines.append(f"- {item['name']}: {OUTCOME[VOLATILE]}")
                outcomes.append(VOLATILE)
        # links resolve against what EXISTS plus what sits on this very card — never against an
        # item that was skipped or went to its own card
        card_keys = {(i["kind"], slug(i["name"])) for i in batch}
        for item in batch:
            resolved, notes = await self._resolve_links(item.pop("_links"), batch=card_keys, cache=cache)
            if resolved:
                item["links"] = resolved
            for n in notes:
                lines.append(f"- {item['name']}: {n}")
        if batch:
            source = self.evidence[0].source if self.evidence else "the sweep"
            n = len(batch)
            out = await self.ctx.propose.capture(
                Proposal(intent="batch:hydrate",
                         content=f"Save {n} new {'record' if n == 1 else 'records'} from {source}?",
                         evidence=self.evidence, provenance=self._prov(Provenance.AGENT_INFERRED),
                         meta={"items": batch, **self._meta()}),
                judge=None, message=self.message)
            outcomes.append(out)
            lines.insert(0, f"{n} new on one card — relay each item (keep, edit or drop), then "
                            "decide(card_id, true, edited='[{\"name\": …, \"note\": …}, {\"name\": …, \"drop\": true}]')"
                         if out == "pending" else f"couldn't card the batch ({out})")
        # the TRUE token: a card up → pending; every item landed → applied; none → failed; else partial
        ok = {"applied", "collapsed"}
        if any(o in ("pending", "conflict") for o in outcomes):
            outcome = "pending"
        elif outcomes and all(o in ok for o in outcomes):
            outcome = "applied"
        elif any(o in ok for o in outcomes):
            outcome = "partial"
        elif outcomes and all(o == VOLATILE for o in outcomes):
            outcome = VOLATILE
        else:
            outcome = "failed"
        return CaptureResult("\n".join(lines), outcome)

    # ── reads (for the tool loop; the MCP server reads the store itself) ──

    async def find_task(self, query: str) -> CaptureResult:
        hits = await store.find_tasks(str(query), include_done=True)
        if not hits:
            return CaptureResult("no task matches that", "none")
        lines = [f"- {t.text} · {t.status}" + (f" ({t.drop_reason})" if t.status == "dropped" and t.drop_reason else "")
                 + (f" · {when_label(t.deadline, self.ctx.now)}" if t.deadline else "")
                 for t in hits]
        return CaptureResult("\n".join(lines), "found")

    async def find_events(self, query: str) -> CaptureResult:
        hits = await store.find_events(str(query))
        if not hits:
            return CaptureResult("no event matches that", "none")
        return CaptureResult("\n".join(f"- {e.summary} · {when_label(e.at, self.ctx.now)}" for e in hits), "found")
