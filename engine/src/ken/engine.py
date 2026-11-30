"""Engine — wire the parts and run the loop. One long-lived process.

The loop, minimally: pump the inbox (a message is one `reconcile()` turn by kip, a typed
write one capture), then the time-driven work. Interfaces drain the outbox and fill the
inbox on their own.

V1 keeps this a plain object with an explicit `tick()`, so it is trivial to
drive from a test. The always-on daemon is a thin wrapper over `tick()`.
"""
from __future__ import annotations

import asyncio
import json

from .agents.assistant import READS, reconcile
from .agents.base import Context
from .capabilities import MemoryReader, Proposer
from .consent import gate
from .contracts import ActionKind, Evidence, Provenance, Renderable, RenderableKind
from .conversation import bus
from .memory import store
from .util import new_id, now_ms, real_ms

_HEARTBEAT_MS = 15_000            # write the liveness heartbeat at most this often
_TODAY_EVERY_MS = 15 * 60_000     # republish the Today panel this often


def _said_at(action) -> int | None:
    """tell(at=...): when the message was said, ms epoch (validated by the MCP server)."""
    at = (action.meta or {}).get("at")
    return at if isinstance(at, int) and not isinstance(at, bool) else None


def _provenance_of(action) -> Provenance | None:
    """The provenance this action's writes may carry. The CHANNEL is the ceiling (an
    interface stamps it from the credential that authenticated the call: `mcp:user`,
    `mcp:agent:<name>`, `cli:local`…); `meta.provenance` is what the caller asked for. An
    ask above the ceiling is clamped and audited by the caller's outcome line — an agent
    token can never write as the user. None = each capture's own default."""
    if str(action.channel or "").startswith("mcp:agent"):
        return Provenance.WORLD                     # an agent token: world input, whatever it asked (or did not)
    asked = str((action.meta or {}).get("provenance") or "").lower()
    if not asked:
        return None
    if asked == "user":
        return Provenance.USER_INSTRUCTED           # the user's own instruction, relayed by a client
    return Provenance.AGENT_INFERRED                # an agent's own words under the user's ceiling


async def kip_context(cid: str, message: str, action_id: str = "") -> Context:
    """What one reconcile() turn reads: the conversation's history, the live reader, the gated
    write path (authored "kip", carrying the action id), and Kip's memory preloaded."""
    ctx = Context(conversation_id=cid, now=now_ms(), message=message)
    ctx.history = await bus.history(cid, author="kip")
    ctx.memory = MemoryReader()
    ctx.propose = Proposer(conversation_id=cid, author="kip", action_id=action_id or None)
    for ns in READS:
        ctx.structured += await store.get_structured(ns + ".")
    ctx.tasks = await store.open_tasks()
    ctx.events = await store.recent_events()
    return ctx


class Engine:
    def __init__(self) -> None:
        self.llm = None                            # the model reconcile() reads messages with (app sets it)
        self.judge = None                          # the judge for every write (app sets it)
        self.rank = None                           # the Today panel's ranker (app sets it)
        self._today_at = 0                         # when the Today panel was last published
        self._last_heartbeat = 0                   # throttles the liveness write
        self._last_sched_min = -1                  # the time-driven work runs once a minute
        self._chatting: set[str] = set()   # Inbox items with a Dreamer turn running
        self._background: set = set()      # those turns' tasks (a reference, so none is collected mid-run)

    # ── respond (the inbound half) ───────────────────────────────────────────

    async def pump_inbox(self) -> None:
        """Drain the inbox — a durable work queue — and acknowledge the batch.

        Semantics are at-least-once: act on each action, then ack the whole batch
        (mark handled). An action is acked even when its dispatch fails, so one
        bad action never jams the queue (the blocked-bot retry storm); the
        failure is audited, not swallowed. A crash between acting and the ack
        replays the action on restart — but the critical effects are idempotent
        (a re-approve resolves to 'no_pending', a re-'done' is a no-op), so only a
        rare duplicate chat reply can slip through, an accepted V1 risk."""
        done: list[int] = []
        for seq, action in await bus.take_unhandled_actions():
            try:
                await self._dispatch_action(action)
            except Exception as exc:  # noqa: BLE001 — one bad action must not jam the rest
                await self._audit("action_error", action.id, repr(exc))
            done.append(seq)
        await bus.mark_handled_many(done)

    async def _dispatch_action(self, action) -> None:
        if action.kind == ActionKind.MESSAGE:
            await self._reconcile(action)
        elif action.kind == ActionKind.ACTION_RESPONSE:
            await self._dispatch_token(action)
        elif action.kind == ActionKind.TOOL:
            await self._dispatch_tool(action)

    # the typed writes an interface may post without a model turn: one capture each
    _TOOLS = frozenset({"add_task", "complete_task", "discard_task", "reschedule_task", "log_event",
                        "remember", "forget", "hydrate", "schedule_task", "assign_task", "link_tasks"})

    async def _dispatch_tool(self, action) -> None:
        """A typed write from an interface (the MCP tools): `{"tool": name, "args": {…}}` in
        the action text. No model turn — the named capture runs through the judge and the
        gate (no agent is needed), and the reply carries the TRUE outcome plus the ids of the
        cards THIS action raised. Provenance follows the action's channel ceiling."""
        from .captures import Captures
        from .util import parse_when
        cid = action.conversation_id
        try:
            spec = json.loads(action.text or "{}")
            tool, args = str(spec.get("tool", "")), dict(spec.get("args") or {})
        except (ValueError, TypeError, AttributeError):
            tool, args = "", {}
        if tool == "inbox_chat":                       # one Dreamer turn on one Inbox item
            if str(action.channel or "").startswith("mcp:agent"):   # the Inbox is the user's
                await self._reply(cid, action.id, "the Inbox is the user's", outcome="forbidden")
                return
            item_id = str(args.get("item_id") or "")
            if item_id in self._chatting:                 # one turn per item at a time
                await self._reply(cid, action.id, "The Dreamer is still answering your last message.", outcome="busy")
                return
            # a reasoning turn takes a minute or two: it runs beside the loop, which keeps answering
            self._chatting.add(item_id)
            t = asyncio.create_task(self._inbox_chat(action, item_id, str(args.get("text") or "")))
            self._background.add(t)
            t.add_done_callback(self._background.discard)
            return
        if tool not in self._TOOLS:
            await self._audit("tool_unknown", action.id, tool or (action.text or "")[:80])
            await self._reply(cid, action.id, f"no such tool: {tool!r}", outcome="invalid")
            return
        source = str((action.meta or {}).get("source") or action.channel)
        # a typed write needs no history, no preload: the minimal context (live memory +
        # the gated write path), not the assistant's full chat assembly
        ctx = Context(conversation_id=cid, now=now_ms(), message=f"{tool} {json.dumps(args, sort_keys=True)}")
        ctx.propose = Proposer(conversation_id=cid, author="kip", action_id=action.id)   # "kip": the engine's author tag
        ctx.task_id = str((action.meta or {}).get("task_id") or "")
        ctx.provenance = _provenance_of(action)
        cap = Captures(ctx, judge=self.judge, message=ctx.message,
                       evidence=[Evidence(ref=str((action.meta or {}).get("ref") or action.id), source=source)],
                       provenance=ctx.provenance, parse_when=parse_when)
        try:
            r = await getattr(cap, tool)(**args)
        except TypeError as exc:                       # wrong arguments: say so, write nothing
            await self._reply(cid, action.id, f"bad arguments for {tool}: {exc}", outcome="invalid")
            return
        except Exception as exc:  # noqa: BLE001 — a failed write is loud, never silent
            await self._audit("tool_error", action.id, f"{tool}: {exc!r}")
            await self._reply(cid, action.id, f"couldn't {tool}: {exc}", outcome="error")
            return
        await self._reply(cid, action.id, r.text, outcome=r.outcome, tool=tool, via=source)

    async def _inbox_chat(self, action, item_id: str, text: str) -> None:
        from . import dream
        try:
            r = await dream.chat(item_id, text, judge=self.judge, action_id=action.id)
            await self._reply(action.conversation_id, action.id, r["reply"], outcome=r["outcome"], tool="inbox_chat",
                              extra={"actions": r["actions"], "closed": r["closed"]})
        except Exception as exc:  # noqa: BLE001 — a failed turn answers, never leaves the client waiting
            await self._audit("tool_error", action.id, f"inbox_chat: {exc!r}")
            await self._reply(action.conversation_id, action.id, f"The Dreamer could not answer: {exc}", outcome="error")
        finally:
            self._chatting.discard(item_id)

    async def _reply(self, cid: str, action_id: str, text: str, *, outcome: str,
                     tool: str = "", via: str = "", silent: bool = False, extra: dict | None = None) -> None:
        """The structured answer to one inbound action: text for a human, `outcome` and
        `result` for code, and the cards this action raised. Posted as kip. `silent` draws
        nothing in a stream and enters no model history (an empty text does the latter)."""
        body = {"reply_to": action_id, "text": text, "outcome": outcome,
                "cards": await gate.cards_for(action_id, cid),
                "result": [{"tool": tool, "outcome": outcome, "text": text}] if tool else []}
        if via:
            body["via"] = via
        if extra:
            body.update(extra)
        if silent:
            body["silent"] = True
        await bus.append_renderable(Renderable(
            id=new_id(), conversation_id=cid, kind=RenderableKind.ADVICE, author="kip",
            body=body, at=now_ms()))

    async def _reconcile(self, action) -> None:
        """A message (`tell`, `POST /`): one reconcile() turn, written and answered as kip in the
        conversation it came from. No agent is looked up. (ARCHITECTURE.md)"""
        cid, meta = action.conversation_id, action.meta or {}
        ctx = await kip_context(cid, action.text or "", action.id)
        ctx.task_id, ctx.provenance, ctx.action_id = str(meta.get("task_id") or ""), _provenance_of(action), action.id
        ctx.source = str(meta.get("source") or action.channel or "")
        ctx.ref, ctx.said_at = str(meta.get("ref") or ""), _said_at(action)
        out = await reconcile(ctx, llm=self.llm, judge=self.judge)
        if out is None:
            return
        # the reply echoes the action's id with the cards it raised, so the caller that waits
        # for the answer to ITS message can tell it from any other post
        body = {**(out.body or {}), "text": out.text, "reply_to": action.id,
                "cards": await gate.cards_for(action.id, cid)}
        if out.error:
            body["type"] = "error"   # a loud failure — the interface flags it (▲)
        await bus.append_renderable(Renderable(
            id=new_id(), conversation_id=cid, kind=RenderableKind.ADVICE, author="kip",
            body=body, at=now_ms()))

    async def _dispatch_token(self, action) -> None:
        """A tapped token calls one internal, validated tool — never an external
        side effect (ARCHITECTURE.md). An approve/reject closes a
        consent ask; an unknown token does nothing but audit."""
        token = action.token or ""
        if token.startswith(("approve:", "reject:")):
            ask_id = token.split(":", 1)[1]
            if str(action.channel or "").startswith("mcp:agent"):
                # consent is the USER's: an agent token can raise a card, never answer one
                await self._audit("consent_forbidden", action.id, f"{action.channel}: {token}")
                await self._reply(action.conversation_id, action.id, "", outcome="forbidden", silent=True)
                return
            stamp = gate._ACTION.set(action.id)      # a card raised by this decision (reasked, restaled) is ITS card
            try:
                out = await gate.resolve(ask_id, approved=token.startswith("approve:"),
                                         conversation_id=action.conversation_id, edited=action.text)
            finally:
                gate._ACTION.reset(stamp)
            # the true outcome for a client that decided by tool (applied / rejected / restaled /
            # no_pending / act); silent, the gate already posted the human confirmation
            await self._reply(action.conversation_id, action.id, "", outcome=out, silent=True)
        else:
            await self._audit("unknown_token", action.id, token)

    # ── the loop ─────────────────────────────────────────────────────────────

    async def tick(self) -> None:
        """One turn: hear the user (pump the inbox), then the once-a-minute time-driven
        work (the Today panel, the maintainer, the Dreamer)."""
        # heartbeat FIRST (throttled), so the header goes live the moment the loop is
        # running. A truly dead engine is still caught by the process supervisor.
        hb = real_ms()        # liveness stays on the wall clock, even under KEN_NOW
        if hb - self._last_heartbeat >= _HEARTBEAT_MS:
            self._last_heartbeat = hb
            await store.bump("tick", hb)
        await self.pump_inbox()
        now = now_ms()
        # time-driven work: check once a minute
        now_min = now // 60_000
        if now_min != self._last_sched_min:
            self._last_sched_min = now_min
            if now - self._today_at >= _TODAY_EVERY_MS:
                self._today_at = now
                await self._run_today(now)
            await self._run_maintainer(now)
            await self._run_dreamer(now)

    async def _run_today(self, now: int) -> None:
        """Republish the Today panel: the lanes `tasks` and `/today` read. Decisions (when on)
        ranks the untimed tasks into today / this week; one failure never aborts the tick."""
        from .agents import assistant_view as view
        try:
            tasks = await store.open_tasks()
            untimed = [t.text for t in tasks if not t.deadline]
            scores = None
            if self.rank and untimed:
                scores = await self.rank(untimed, instructions=view.RUBRIC_ASK, rubric=view.RUBRIC)
                if scores is not None and len(scores) != len(untimed):
                    scores = None                 # a short or odd answer: the deterministic lanes
            await store.set_view(bus.MAIN, view.build_view(
                tasks, now, events=await store.recent_events(200), done=await store.done_since(now - 7 * 86_400_000),
                scores=scores, ranked_at=now if scores is not None else None))
        except Exception as exc:  # noqa: BLE001 — audited, never fatal
            await self._audit("today_error", "today", repr(exc))

    async def _run_maintainer(self, now: int) -> None:
        """The daily maintenance pass (stale-task cards); one failure never aborts the tick."""
        try:
            from . import maintain
            await maintain.run_scheduled(now)
        except Exception as exc:  # noqa: BLE001 — audited, never fatal
            await self._audit("maintain_error", "maintainer", repr(exc))

    async def _run_dreamer(self, now: int) -> None:
        """Start the Dreamer's night when it is due (it runs in the background); never fatal."""
        try:
            from . import dream
            await dream.run_scheduled(now)
        except Exception as exc:  # noqa: BLE001 — audited, never fatal
            await self._audit("dream_error", "dreamer", repr(exc))

    async def _audit(self, kind: str, ref: str, reason: str) -> None:
        from . import db as _db
        await _db.audit(kind, ref, reason)
