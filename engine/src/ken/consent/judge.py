"""The judge — the machine skeptic in front of the consent gate. (ARCHITECTURE.md)

An agent write earns its place before it lands: it passes the judge, then the
consent checkpoint, then storage. The judge only ever *chooses* an outcome for a
proposal — it NEVER authors content, and it NEVER drops one. Its three verdicts:

- keep      — new and worth keeping.
- collapse  — a confident duplicate of an existing entry (named by target_id).
- conflict  — clashes with an existing belief (named by target_id) → the gate asks.

The real judge is LLM-backed on the user's configured **fast tier** (structured
JSON: a verdict enum + an optional target id + a one-line reason). The gate injects
it, so a test can inject a deterministic fake and exercise every route with no
network. The judge is domain-free: it reasons over the closed noun set and the
generic reconcile targets, never over any one domain's specifics.

For a proposal marked `durable` (a typed write of a description) the same request asks
one more question: does the text stay true for months? The answer is `Decision.durable`,
apart from the verdict: the three verdicts stay as they are. On a clear no the GATE sends
the write back to its caller (the outcome `volatile`), who reads why and sends better
text. That is a refusal the caller sees, never a silent drop, and the judge writes no text.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from enum import Enum
from typing import Protocol


class Verdict(str, Enum):
    KEEP = "keep"
    COLLAPSE = "collapse"
    CONFLICT = "conflict"


# A checked description is refused when the judge gives its text less than this chance to stay true.
# Low on purpose: a good note that is refused costs more than a weak note that is saved.
DURABLE_MIN = 0.3


@dataclass(frozen=True)
class Decision:
    """The judge's whole output. It carries NO content — the gate stores the
    proposal's content, never anything the judge produced. `target_id` names the
    existing entry a collapse duplicates or a conflict clashes with. The judge never
    drops a write: every proposal is kept, collapsed onto a duplicate, or raised as a
    conflict for the user to confirm."""
    verdict: Verdict
    target_id: str | None = None
    reason: str = ""
    durable: float | None = None      # the chance that the text stays true for months; None = not asked, or no answer

    @property
    def volatile(self) -> bool:
        """The judge answered, and the text tells how the thing is today. No answer is never volatile."""
        return self.durable is not None and self.durable < DURABLE_MIN


def keep(*, reason: str = "") -> Decision:
    return Decision(Verdict.KEEP, reason=reason)


def collapse(target_id: str, *, reason: str = "") -> Decision:
    return Decision(Verdict.COLLAPSE, target_id=target_id, reason=reason)


def conflict(existing_id: str, *, reason: str = "") -> Decision:
    return Decision(Verdict.CONFLICT, target_id=existing_id, reason=reason)


class JudgeError(RuntimeError):
    """The judge could not reach a verdict (model outage, or an unparseable answer).
    The gate treats this as a LOUD failure: no write, a visible error. No fallback."""


class Judge(Protocol):
    """The dependency the gate runs first for an agent proposal. Injected, not built
    inside the gate, so tests substitute a deterministic fake with no network."""
    async def __call__(self, proposal, *, message: str, existing: list) -> Decision: ...


# ── the LLM-backed judge (fast tier, structured JSON) ────────────────────────

_SYSTEM = (
    "You are a strict memory skeptic. An agent proposes to store one item. Decide its "
    "fate — you NEVER write, edit, or drop content, you only choose ONE verdict:\n"
    "- keep: the item is new and worth keeping.\n"
    "- collapse: the item duplicates an existing entry — set target_id to that entry's "
    "id. Only when you are confident it is the same thing with the SAME value; when "
    "unsure, keep.\n"
    "- conflict: the item contradicts an existing belief (a different claim or a different "
    "value for the same subject) — set target_id to that belief's id. For a preference or "
    "fact, the same subject with a DIFFERENT value is a conflict, never a collapse.\n"
    "An EVENT is an append-only record of something that HAPPENED — it has no current "
    "value to contradict, so an event is only ever keep or collapse, NEVER conflict.\n"
    "Reply with ONE JSON object and nothing else: "
    '{"verdict":"keep|collapse|conflict","target_id":"<id or null>",'
    '"reason":"<one short line>"}'
)


# The one more question for a description, as a statement: Decisions gives its probability, the LLM judge says
# true or false.
_DURABLE = (
    "The proposed text stays true for months with no edits. It says what the thing is, who the person is, why "
    "it exists or matters, or where to look. It does NOT tell how the thing is today: no count of what it holds, "
    "no version, no list of its present contents or sections, no progress, and no 'not yet', 'not in it' or "
    "'so far' state. These are not such a state: the date of a decision or an event, a year or a number in a "
    "name, digits in a link, a role, a tagline, and what the thing is for."
)
_SYSTEM_DURABLE = (
    "\nThe item describes a person, a project or an asset. Also judge its text, apart from the verdict. Is this "
    "statement true? " + _DURABLE + ' Add "durable": true or false to the JSON object. When unsure, true.'
)


def _render_existing(existing: list) -> str:
    """The bounded slice, as plain lines the model reads. Each line leads with the id
    the model must echo back as target_id. Generic over the noun objects."""
    lines = []
    for e in existing:
        eid = getattr(e, "id", None) or getattr(e, "kind", "?")
        label = getattr(e, "text", None) or getattr(e, "content", None) \
            or getattr(e, "summary", "")
        kind = getattr(e, "kind", "")
        lines.append(f"- [{eid}] {kind + ': ' if kind else ''}{label}".rstrip())
    return "\n".join(lines) if lines else "(nothing comparable stored yet)"


class LlmJudge:
    """The real judge. Wraps an LLM pinned to the fast tier. Parses a strict JSON
    verdict; anything it cannot parse into a known verdict raises JudgeError, so the
    gate fails loud rather than guessing."""

    def __init__(self, llm) -> None:
        self._llm = llm

    async def __call__(self, proposal, *, message: str, existing: list) -> Decision:
        prompt = (
            f"User's latest message:\n{message or '(none)'}\n\n"
            f"Proposed to store ({proposal.intent}):\n{proposal.content}\n\n"
            f"Existing comparable entries:\n{_render_existing(existing)}"
        )
        system = _SYSTEM + (_SYSTEM_DURABLE if getattr(proposal, "durable", False) else "")
        try:
            raw = await self._llm.complete(system, [{"role": "user", "content": prompt}])
        except Exception as exc:
            raise JudgeError(f"judge model failed: {exc}") from exc
        return _parse(raw)


def _parse(raw: str) -> Decision:
    """A verdict from the model's JSON. We read ONLY verdict / target_id / reason —
    never any content field, so the model cannot smuggle stored text through the
    judge. An unknown or missing verdict is a JudgeError (loud, no guess). `durable` is
    read only as true or false; anything else is no answer."""
    text = (raw or "").strip()
    if text.startswith("```"):                       # tolerate a fenced block
        text = text.strip("`")
        text = text[text.find("{"):]
    try:
        data = json.loads(text[text.find("{"): text.rfind("}") + 1])
    except (json.JSONDecodeError, ValueError) as exc:
        raise JudgeError(f"judge gave no JSON verdict: {raw!r}") from exc
    try:
        verdict = Verdict(str(data.get("verdict", "")).strip().lower())
    except ValueError as exc:
        raise JudgeError(f"judge gave an unknown verdict: {data.get('verdict')!r}") from exc
    target = data.get("target_id")
    target = str(target) if target not in (None, "", "null") else None
    said = data.get("durable")
    return Decision(verdict, target_id=target, reason=str(data.get("reason", "")),
                    durable=float(said) if isinstance(said, bool) else None)

