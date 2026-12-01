"""What a reconcile() turn reads (Context) and what it returns (Advice).

The one rule: reconcile() never writes to memory. It proposes through `ctx.propose`, and the
gate is the single applier.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..contracts import Event, Evidence, StructuredEntry, Task

# ── the assembled context a turn reads (built by the engine) ──

@dataclass
class Context:
    conversation_id: str
    now: int
    structured: list[StructuredEntry] = field(default_factory=list)
    tasks: list[Task] = field(default_factory=list)
    events: list[Event] = field(default_factory=list)   # recent events
    message: str = ""            # the user text
    history: list[dict] = field(default_factory=list)   # LLM-ready [{role, content}]
    task_id: str = ""            # set when the message is a REPORT on one task (tell with task_id)
    action_id: str = ""          # the inbound action this turn answers (evidence ref for its captures)
    ref: str = ""                # a caller-given evidence ref (a permalink) that outranks the action id
    source: str = ""             # who sent it: the tell() source tag, or the channel
    said_at: int | None = None   # ms epoch the message was SAID (tell(at=...)); None = now
    provenance: Any = None       # the provenance this turn's writes carry (clamped by the caller's
                                 # token ceiling); None = each capture's default
    principal: Any = None        # the caller (principals.py): what it may propose. None = Ken itself
    # ── injected capabilities (built by the engine) ──
    # The preloaded structured/tasks/events above are the default-prompt SNAPSHOT —
    # the reliability floor. These capabilities are the LIVE + WRITE paths tools use.
    # Typed loosely (Any) so this module never imports the engine's store/gate —
    # the composition layer holds those. See capabilities.py.
    memory: Any = None           # MemoryReader — read-only, live
    propose: Any = None          # Proposer — the write path, through the gate


# ── what a turn returns ──

@dataclass
class Advice:
    """No state change. Rendered to an interface."""
    text: str
    evidence: list[Evidence] = field(default_factory=list)
    error: bool = False   # a loud failure (e.g. the model was unreachable) — nothing
                          # was saved; the interface flags it (▲) and offers a retry
    body: dict = field(default_factory=dict)   # extra structured fields for the interface
                                               # (e.g. a brief's sections); text stays the fallback
