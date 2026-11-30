"""The injected capabilities — the engine's seam onto memory.

ctx.memory is READ-ONLY and always LIVE. ctx.propose is the WRITE path through the gate (complete/reschedule are
fast-track but AUDITED). ctx.view publishes the standing panel. No network — a real
temp DB, no LLM.
"""
import json

from ken import db
from ken.capabilities import MemoryReader, Proposer, ViewPublisher
from ken.contracts import Provenance
from ken.memory import store


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()


# ── ctx.memory: live ─────────────────────────────────────────────────────────

async def test_memory_open_tasks_is_live(tmp_path):
    await _setup(tmp_path)
    mem = MemoryReader()
    assert await mem.open_tasks() == []                 # live: nothing yet
    await store.add_task("call mom", Provenance.AGENT_INFERRED)
    assert [t.text for t in await mem.open_tasks()] == ["call mom"]   # sees the new task NOW


async def _log_event(summary, at=1000):
    from ken.agents import Proposal
    from ken.consent import gate
    await gate.apply(Proposal(intent="event", content=summary, at=at),
                     conversation_id="main", author="Assistant")


async def test_memory_recent_events_is_live(tmp_path):
    await _setup(tmp_path)
    mem = MemoryReader()
    assert await mem.recent_events() == []                   # live: nothing yet
    await _log_event("ran 10k")
    assert [e.summary for e in await mem.recent_events()] == ["ran 10k"]   # sees it NOW


# ── ctx.propose: the write path through the gate, audited ────────────────────

async def _agent_log(action_prefix):
    async with db.get_db() as c:
        rows = await (await c.execute("SELECT kind, ref, reason FROM audit ORDER BY at")).fetchall()
    return [(r["reason"].removeprefix("by ").split(":")[0], r["kind"], r["ref"]) for r in rows
            if r["kind"].startswith(action_prefix)]


async def test_propose_complete_goes_through_the_gate_and_is_audited(tmp_path):
    await _setup(tmp_path)
    tid, _ = await store.add_task("water plants", Provenance.AGENT_INFERRED)
    prop = Proposer(conversation_id="main", author="Assistant")
    assert await prop.complete(tid) == "completed"
    assert await store.open_tasks() == []                   # applied by the gate
    assert await _agent_log("complete") == [("Assistant", "completed", tid)]   # audited


async def test_propose_complete_missing_task_is_task_absent(tmp_path):
    await _setup(tmp_path)
    prop = Proposer(conversation_id="main", author="Assistant")
    assert await prop.complete("no-such-id") == "task_absent"


_FUTURE = 9_999_999_999_999                                # ~year 2286 — safely ahead of now


async def test_propose_reschedule_goes_through_the_gate_and_is_audited(tmp_path):
    await _setup(tmp_path)
    tid, _ = await store.add_task("ring the plumber", Provenance.AGENT_INFERRED)
    prop = Proposer(conversation_id="main", author="Assistant")
    assert await prop.reschedule(tid, _FUTURE) == "rescheduled"
    task = (await store.open_tasks())[0]
    assert task.deadline == _FUTURE                    # re-timed by the gate
    assert await _agent_log("reschedule") == [("Assistant", "rescheduled", tid)]   # audited


async def test_gate_reschedule_refuses_a_past_time(tmp_path):
    # defense-in-depth: the past-time floor lives in the gate, not only the Assistant
    # closure — so ANY proposer is refused, and the dead schedule is never applied.
    await _setup(tmp_path)
    tid, _ = await store.add_task("ring the plumber", Provenance.AGENT_INFERRED,
                                  deadline=9_000)
    prop = Proposer(conversation_id="main", author="Assistant")
    assert await prop.reschedule(tid, 1) == "reschedule_invalid"     # 1 ms epoch is long past
    assert (await store.open_tasks())[0].deadline == 9_000      # unchanged, not nulled


async def test_gate_reschedule_refuses_a_missing_time(tmp_path):
    await _setup(tmp_path)
    tid, _ = await store.add_task("ring the plumber", Provenance.AGENT_INFERRED,
                                  deadline=9_000)
    prop = Proposer(conversation_id="main", author="Assistant")
    assert await prop.reschedule(tid, None) == "reschedule_invalid"  # None would null the time
    assert (await store.open_tasks())[0].deadline == 9_000      # schedule survives


# ── ctx.view: publish the standing panel to a session ────────────────────────

async def test_view_publish_writes_the_panel(tmp_path):
    await _setup(tmp_path)
    view = ViewPublisher("main")
    await view.publish({"title": "Today", "blocks": [{"type": "divider"}]})
    async with db.get_db() as c:
        row = await (await c.execute(
            "SELECT body FROM views WHERE conversation_id='main'")).fetchone()
    assert json.loads(row["body"]) == {"title": "Today", "blocks": [{"type": "divider"}]}
