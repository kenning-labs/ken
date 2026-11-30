"""The Today panel — the deterministic spec, and that the engine publishes it."""
import json
from datetime import datetime

from ken import db
from ken.agents import assistant_view
from ken.contracts import Provenance, Task
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store

_NOW = int(datetime(2026, 8, 14, 9, 0).timestamp() * 1000)  # noqa: DTZ001 — local, by design


def _agenda_texts(view):
    return [i["text"] for b in view["blocks"] if b["type"] == "agenda" for i in b["items"]]


def _lane(view, label):
    (lanes,) = [b for b in view["blocks"] if b["type"] == "lanes"]
    return next(ln for ln in lanes["items"] if ln["label"] == label)


def test_build_view_is_the_bridge():
    view = assistant_view.build_view(
        [Task(id="a", text="finish report"), Task(id="b", text="call dentist")], _NOW)
    assert view["title"] == "today" and "Aug 14" in view["subtitle"]
    head = view["blocks"][0]
    assert head["type"] == "note" and head["strong"] and head["text"] == "Nothing for today."
    assert head["tail"] == "2 open"
    assert view["blocks"][1]["type"] == "timeline" and view["blocks"][1]["marks"] == []
    assert _lane(view, "someday")["count"] == 2                 # untimed + no ranker → someday
    assert _lane(view, "someday")["names"] == "finish report · call dentist"
    assert not [b for b in view["blocks"] if b["type"] == "agenda"]   # nothing first → no cards
    nudge = view["blocks"][-1]
    assert nudge["accent"] and nudge["text"] == "pick one for today: finish report?"


async def _view_of(conversation_id):
    async with db.get_db() as c:
        row = await (await c.execute(
            "SELECT body FROM views WHERE conversation_id=?", (conversation_id,))).fetchone()
    return json.loads(row["body"]) if row else None


def test_timed_tasks_land_by_time_and_the_overdue_one_is_a_red_card():
    hour = 3_600_000
    view = assistant_view.build_view([
        Task(id="p", text="pay the invoice", deadline=_NOW - 50 * hour),      # 2 days ago
        Task(id="m", text="call mom", deadline=_NOW + 2 * hour),              # today 11:00
        Task(id="w", text="dentist", deadline=_NOW + 3 * 24 * hour),          # this week
        Task(id="s", text="renew passport", deadline=_NOW + 30 * 24 * hour)], _NOW)  # someday
    assert view["blocks"][0]["text"] == "1 overdue, 1 for today."
    assert view["blocks"][1]["marks"] == [11 * 60]                # only today's task marks the strip
    assert [ _lane(view, l)["count"] for l in ("overdue", "today", "this week", "someday")] == [1, 1, 1, 1]
    (agenda,) = [b for b in view["blocks"] if b["type"] == "agenda"]
    first, second = agenda["items"]
    assert first["edge"] == "bad" and first["text"] == "pay the invoice" and "2d overdue" in first["when"]
    assert second["edge"] == "high" and second["text"] == "call mom" and "overdue" not in second["when"]
    assert view["blocks"][-1]["text"] == "ask kip to reschedule the 1 overdue, or tap done"


def test_scores_sort_the_untimed_backlog_into_lanes():
    # scores are aligned with the UNTIMED tasks; a timed task in between is placed by time.
    # Rounded to the rubric step: 2.0 ("today", confidently) IS today, not "this week".
    hour = 3_600_000
    tasks = [Task(id="a", text="urgent: fix prod"), Task(id="t", text="dentist", deadline=_NOW + 30 * 24 * hour),
             Task(id="b", text="book flights"), Task(id="c", text="learn Rust someday")]
    view = assistant_view.build_view(tasks, _NOW, scores=[2.0, 1.2, 0.2], ranked_at=_NOW)
    assert _lane(view, "today")["names"] == "urgent: fix prod"
    assert _lane(view, "this week")["names"] == "book flights"
    assert _lane(view, "someday")["names"] == "dentist · learn Rust someday"
    assert "ranked 09:00" in view["subtitle"]
    assert view["blocks"][-1]["text"] == "next up: urgent: fix prod"


def test_long_text_never_wraps_and_names_are_capped():
    tasks = [Task(id=str(i), text=f"task {i} " + "x" * 80) for i in range(6)]
    view = assistant_view.build_view(tasks, _NOW)
    names = _lane(view, "someday")["names"]
    assert names.endswith("· +4") and all(len(n) <= 24 for n in names.split(" · ")[:-1])
    assert _lane(view, "someday")["count"] == 6                   # the lane still shows the true total


def test_done_tasks_and_events_this_week_make_the_bars():
    from types import SimpleNamespace
    ev = [SimpleNamespace(summary="lunch with Sarah", at=_NOW - 86_400_000),
          SimpleNamespace(summary="ancient", at=_NOW - 30 * 86_400_000)]
    done = [Task(id="d1", text="shipped the coder agent", status="done", completed_at=_NOW - 3_600_000),
            Task(id="d2", text="old done thing", status="done", completed_at=_NOW - 20 * 86_400_000),
            Task(id="d3", text="done before completion times existed", status="done")]   # completed_at None
    view = assistant_view.build_view([], _NOW, events=ev, done=done)
    assert view["blocks"][0]["text"] == "Nothing open. Clear."
    assert view["blocks"][0]["tail"] == "0 open · 1 done this week · 1 happened"
    (bars,) = [b for b in view["blocks"] if b["type"] == "bars"]
    d, h = bars["items"]
    assert d["label"] == "done ·7d" and d["level"] == "good" and d["count"] == 1 and "coder agent" in d["tail"]
    assert h["label"] == "happened" and h["count"] == 1 and "lunch with Sarah" in h["tail"]


async def test_the_engine_publishes_the_today_view(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await store.add_task("water plants", Provenance.AGENT_INFERRED)
    await Engine()._run_today(_NOW)
    view = await _view_of(bus.MAIN)
    assert "water plants" in _lane(view, "someday")["names"]


class _FakeRank:
    def __init__(self, scores): self.scores, self.seen = scores, None
    async def __call__(self, items, *, instructions, rubric):
        self.seen = items
        return self.scores


def test_a_date_only_task_is_due_all_day_not_overdue_at_midnight():
    midnight = int(datetime(2026, 8, 14).timestamp() * 1000)          # noqa: DTZ001 — today, 00:00
    yesterday = midnight - 86_400_000
    view = assistant_view.build_view([Task(id="p", text="renew passport", deadline=midnight),
                                      Task(id="q", text="file taxes", deadline=yesterday)], _NOW)
    assert _lane(view, "today")["names"] == "renew passport"       # due today, all day
    assert _lane(view, "overdue")["names"] == "file taxes"          # due yesterday → overdue since midnight
    assert view["blocks"][1]["marks"] == []                          # no clock mark for a date-only task
    (agenda,) = [b for b in view["blocks"] if b["type"] == "agenda"]
    assert agenda["items"][0]["when"].startswith("due ") and "overdue" in agenda["items"][0]["when"]
    assert agenda["items"][1]["when"] == "due Fri"


async def test_a_short_score_list_falls_back_to_unranked_lanes(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await store.add_task("a", Provenance.AGENT_INFERRED)
    await store.add_task("b", Provenance.AGENT_INFERRED)
    eng = Engine()
    eng.rank = _FakeRank([2.9])                                          # 1 score for 2 tasks
    await eng._run_today(_NOW)
    view = await _view_of(bus.MAIN)
    assert _lane(view, "someday")["count"] == 2 and "ranked" not in view["subtitle"]   # published, unranked


async def test_a_tick_publishes_the_panel_at_most_every_15_minutes(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await store.add_task("water plants", Provenance.AGENT_INFERRED)
    eng = Engine()
    await eng.tick()
    assert "water plants" in _lane(await _view_of(bus.MAIN), "someday")["names"]
    async with db.get_db() as c:
        await c.execute("DELETE FROM views")
        await c.commit()
    eng._last_sched_min = -1                                  # the next tick runs the minute's work again
    await eng.tick()
    assert await _view_of(bus.MAIN) is None                   # within 15 minutes: not republished


async def test_completing_a_task_stamps_the_time_and_shows_in_done(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    tid, _ = await store.add_task("water plants", Provenance.AGENT_INFERRED)
    assert await store.done_since(0) == []
    assert await store.complete_task(tid) is True
    (t,) = await store.done_since(0)
    assert t.id == tid and t.status == "done" and t.completed_at is not None
    assert await store.complete_task(tid) is False              # already done: no re-stamp
    await Engine()._run_today(_NOW)
    view = await _view_of(bus.MAIN)
    assert "1 done this week" in view["blocks"][0]["tail"]
    (bars,) = [b for b in view["blocks"] if b["type"] == "bars"]
    assert bars["items"][0]["label"] == "done ·7d" and "water plants" in bars["items"][0]["tail"]


async def test_the_engine_ranks_only_the_untimed_tasks(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await store.add_task("water plants", Provenance.AGENT_INFERRED)
    await store.add_task("dentist", Provenance.AGENT_INFERRED, deadline=_NOW + 3_600_000)
    eng = Engine()
    eng.rank = rank = _FakeRank([2.9])
    await eng._run_today(_NOW)
    assert rank.seen == ["water plants"]                          # the timed one is placed by time
    view = await _view_of(bus.MAIN)
    assert "water plants" in _lane(view, "today")["names"]        # ranked 2.9 → today (with the 10:00 dentist)
    assert "ranked" in view["subtitle"]
