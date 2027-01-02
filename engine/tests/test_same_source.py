"""One source, one open card per thing; and the agent answers Ken's questions about its own writes first.

- A newer card from the same caller and source (`tell(source=...)`) withdraws the older open card the judge
  names as the same commitment or event: the owner sees only the newest, and an audit row says why.
- A question card (is it the same record? which value is true now?) raised by an agent's write waits for that
  agent first (ask-back): its answer carries `questions`, `clarify` answers them, and only what the agent cannot
  answer (unknown, no answer in time) shows to the owner.
"""
import asyncio
import json
from types import SimpleNamespace

from ken import db, mcp_server, principals
from ken.consent import gate
from ken.consent import judge as _judge
from ken.contracts import Action, ActionKind, Evidence, Provenance, RenderableKind, StructuredEntry
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    for name in ("codex", "coder"):
        await principals.add(name, ["read", "propose"])


class Judge:
    """Names the open card whose text holds `same` as the duplicate; keeps everything else. Records each call."""
    def __init__(self, same: str = ""):
        self.same, self.calls = same, []

    async def __call__(self, proposal, *, message, existing):
        self.calls.append([getattr(e, "text", "") for e in existing])
        hit = next((e for e in existing if self.same and self.same in (getattr(e, "text", "") or "")), None)
        return _judge.collapse(hit.id, reason="the same commitment") if hit else _judge.keep()


async def _typed(eng, tool, args, *, channel="mcp:agent:codex", source="claude-code:ken", provenance="agent"):
    a = Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL, channel=channel,
               text=json.dumps({"tool": tool, "args": args}), meta={"provenance": provenance, "source": source},
               at=now_ms())
    await bus.append_action(a)
    await eng.pump_inbox()
    return next(r for _, r in await bus.read_outbox(bus.MAIN, 0)
                if r.kind is RenderableKind.ADVICE and r.body.get("reply_to") == a.id).body


async def _audit(kind):
    async with db.get_db() as c:
        return [(r["ref"], r["reason"]) for r in
                await (await c.execute("SELECT ref, reason FROM audit WHERE kind=? ORDER BY at", (kind,))).fetchall()]


async def _asks(ask_id):
    """Every version of one card in the outbox, oldest first."""
    return [r for _, r in await bus.read_outbox(bus.MAIN, 0) if r.id == ask_id and r.kind is RenderableKind.ASK]


async def _record(kind, content):
    await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject=kind.split(".")[1].replace("_", " ").title(),
                                                  content=content, evidence=[Evidence(ref="m0", source="user")],
                                                  provenance=Provenance.USER_STATED, updated_at=1), change_note="t")


# ── same-source supersede ─────────────────────────────────────────────────────────────

async def test_a_newer_task_card_from_the_same_source_withdraws_the_older_one(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge(same="changes pane")
    first = await _typed(eng, "add_task", {"text": "build the changes pane"})
    assert first["outcome"] == "pending" and eng.judge.calls == []        # nothing to compare: no judge call
    second = await _typed(eng, "add_task", {"text": "wire the what-changed view", "deadline": "2099-01-09"})
    assert eng.judge.calls == [["build the changes pane"]]
    (card,) = await mcp_server.pending_cards()
    assert card["card_id"] == second["cards"][0] and card["question"] == "wire the what-changed view"
    ((ref, why),) = await _audit("card_withdrawn")
    assert ref == first["cards"][0] and f"superseded by card {card['card_id']}" in why and "claude-code:ken" in why
    assert await gate.resolve(first["cards"][0], approved=True) == "no_pending"     # a tap on the old card: nothing
    # the old card in the outbox: a new version with no Yes or No, that names the card that replaced it
    shown, closed = await _asks(first["cards"][0])
    assert shown.actions and closed.actions == [] and closed.body["withdrawn"] is True
    assert closed.body["replaced_by"] == card["card_id"] and closed.body["question"] == "build the changes pane"
    assert "editable" not in closed.body and len(await _asks(card["card_id"])) == 1


async def test_another_source_or_a_keep_leaves_the_older_card_open(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge(same="changes pane")
    await _typed(eng, "add_task", {"text": "build the changes pane"})
    # the same token from another project: another source, never compared
    await _typed(eng, "add_task", {"text": "the changes pane in the app", "deadline": "2099-01-09"}, source="claude-code:app")
    # another caller with the same source tag: not its card either
    await _typed(eng, "add_task", {"text": "ship the changes pane docs"}, channel="mcp:agent:coder")
    assert eng.judge.calls == []
    # the same source, a different commitment: the judge keeps it, both stay
    eng.judge = Judge(same="nothing like it")
    await _typed(eng, "add_task", {"text": "write the release notes"})
    assert len(eng.judge.calls) == 1 and len(await mcp_server.pending_cards()) == 4
    assert await _audit("card_withdrawn") == []


async def test_a_newer_event_card_replaces_the_one_it_repeats(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge(same="cards pane")
    first = await _typed(eng, "log_event", {"text": "built the cards pane"})
    second = await _typed(eng, "log_event", {"text": "finished the cards pane of the TUI"})
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == second["cards"]
    assert (await _audit("card_withdrawn"))[0][0] == first["cards"][0]


async def test_a_judge_that_fails_leaves_both_cards(tmp_path):
    await _setup(tmp_path)
    eng = Engine()

    async def boom(proposal, *, message, existing):
        raise _judge.JudgeError("model down")
    eng.judge = boom
    await _typed(eng, "add_task", {"text": "build the changes pane"})
    body = await _typed(eng, "add_task", {"text": "wire the changes pane"})
    assert body["outcome"] == "pending" and len(await mcp_server.pending_cards()) == 2


async def test_a_newer_card_on_the_same_record_is_withdrawn_with_a_row(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    first = await _typed(eng, "remember", {"kind": "person", "name": "Mira Osei", "note": "designer on the TUI"})
    second = await _typed(eng, "remember", {"kind": "person", "name": "Mira Osei", "note": "lead designer on the TUI"})
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == second["cards"]
    ((ref, why),) = await _audit("card_withdrawn")
    assert ref == first["cards"][0] and "the same record" in why
    assert (await _asks(ref))[-1].actions == [] and (await _asks(ref))[-1].body["replaced_by"] == second["cards"][0]


# ── ask-back ─────────────────────────────────────────────────────────────────────────

async def test_an_agents_identity_question_waits_for_the_agent_first(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "Our  pilot customer")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    (q,) = body["questions"]
    assert body["outcome"] == "conflict" and body["cards"] == []    # a held card is a question, not a card to relay
    assert q["answers"] == ["same", "different", "unknown"]
    assert q["question"] == "Is “Lucas” the same person as “Lucas Tallyhouse”?"
    # the owner sees it nowhere and cannot answer it yet: no list, no outbox card, no tap
    assert await mcp_server.pending_cards() == [] and await mcp_server.pending_count() == 0
    assert await _asks(q["card_id"]) == [] and await gate.cards_for(body["reply_to"]) == []
    assert await gate.resolve(q["card_id"], approved=True) == "no_pending"
    assert [c["card_id"] for c in await mcp_server.pending_cards(channel="mcp:agent:codex")] == [q["card_id"]]
    # only the agent that raised it answers, and only with one of the answers
    other = await _typed(eng, "clarify", {"card_id": q["card_id"], "answer": "same"}, channel="mcp:agent:coder")
    assert other["outcome"] == "no_such_card"
    assert (await _typed(eng, "clarify", {"card_id": q["card_id"], "answer": "maybe"}))["outcome"] == "invalid"
    # the same record, and the note is the one it holds: no card, nothing written
    out = await _typed(eng, "clarify", {"card_id": q["card_id"], "answer": "same"})
    assert out["outcome"] == "collapsed" and out.get("questions") is None
    assert await mcp_server.pending_cards(channel="mcp:agent:codex") == []
    assert [e.kind for e in await store.get_structured("people.")] == ["people.lucas_tallyhouse"]
    assert await _asks(q["card_id"]) == []                          # never shown: nothing to take back


async def test_same_collapses_only_an_exact_repeat_of_a_note(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    # a part of the note the record holds is not the same note: the owner decides
    await _record("people.lucas_tallyhouse", "Runs the Tallyhouse bakery; our pilot customer.")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    card_id = body["questions"][0]["card_id"]
    assert (await _typed(eng, "clarify", {"card_id": card_id, "answer": "same"}))["outcome"] == "released"
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == [card_id]
    await gate.resolve(card_id, approved=False)
    async with db.get_db() as c:
        await c.execute("DELETE FROM pending")
        await c.commit()
    # an empty note matches no record
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    card_id = body["questions"][0]["card_id"]
    async with db.get_db() as c:
        await c.execute("UPDATE pending SET content='' WHERE ask_id=?", (card_id,))
        await c.commit()
    assert (await _typed(eng, "clarify", {"card_id": card_id, "answer": "same"}))["outcome"] == "released"
    assert await _audit("card_withdrawn") == []


async def test_same_with_news_and_different_go_to_the_owner_as_one_clear_card(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    held = body["questions"][0]["card_id"]
    out = await _typed(eng, "clarify", {"card_id": held, "answer": "same"})
    assert out["outcome"] == "released"
    (card,) = await mcp_server.pending_cards()
    assert card["card_id"] == held and card["note"].endswith("claude-code:ken says: it is the same record.")
    # now the owner's card: in the outbox with Yes and No and what the agent said, once
    (shown,) = await _asks(held)
    assert [a.token for a in shown.actions] == [f"approve:{held}", f"reject:{held}"]
    assert shown.body["note"].endswith("says: it is the same record.") and shown.body["subject"] == "Lucas Tallyhouse"
    # answered once: not a question any more
    assert (await _typed(eng, "clarify", {"card_id": card["card_id"], "answer": "different"}))["outcome"] == "expired"
    await gate.resolve(card["card_id"], approved=False)        # not the same: the owner's No asks it again as new
    async with db.get_db() as c:
        await c.execute("DELETE FROM pending")
        await c.commit()
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    # another caller's open ask on the new record (the one-per-target rule keeps this rare: a second writer
    # running in the background) stays the owner's: an agent's answer never takes it away
    theirs = await _stray("mcp:agent:coder")
    out = await _typed(eng, "clarify", {"card_id": body["questions"][0]["card_id"], "answer": "different"})
    assert out["outcome"] == "released" and len(out["cards"]) == 1
    cards = {c["card_id"]: c for c in await mcp_server.pending_cards()}
    assert set(cards) == {theirs, out["cards"][0]}
    card = cards[out["cards"][0]]
    assert card["kind"] == "people.lucas" and card["type"] == "belief"
    assert await gate.resolve(card["card_id"], approved=True) == "applied"
    assert "people.lucas" in {e.kind for e in await store.get_structured("people.")}


async def _stray(raised_by):
    """An open ask on people.lucas, as a second writer in the background could leave it."""
    ask_id = new_id()
    await gate._save_pending(ask_id, SimpleNamespace(content="a baker", evidence=[], meta=None, at=None),
                             kind="people.lucas", conversation_id=bus.MAIN, author="x", raised_by=raised_by)
    return ask_id


async def test_different_withdraws_only_the_same_agents_older_ask_on_the_new_record(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    mine = await _stray("mcp:agent:codex")
    out = await _typed(eng, "clarify", {"card_id": body["questions"][0]["card_id"], "answer": "different"})
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == out["cards"]
    assert any(ref == mine and f"superseded by card {out['cards'][0]}" in why for ref, why in await _audit("card_withdrawn"))


async def test_a_question_no_one_answers_shows_to_the_owner_after_the_limit(tmp_path, monkeypatch):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    monkeypatch.setenv("KEN_NOW", "2099-01-05T10:00")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    assert await mcp_server.pending_cards() == []
    held = body["questions"][0]["card_id"]
    monkeypatch.setenv("KEN_NOW", "2099-01-05T10:11")
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == [held]
    out = await _typed(eng, "clarify", {"card_id": held, "answer": "same"})
    assert out["outcome"] == "expired" and await _asks(held) == []
    await eng.tick()                                              # the minute's work posts the card
    (shown,) = await _asks(held)
    assert shown.actions and await gate.cards_for(body["reply_to"]) == [held]
    await eng.tick()
    assert len(await _asks(held)) == 1                            # once


async def test_a_conflict_the_agent_takes_back_is_withdrawn(tmp_path):
    await _setup(tmp_path)
    eng = Engine()

    async def differs(proposal, *, message, existing):
        return _judge.conflict("people.mira_osei")
    eng.judge = differs
    await _record("people.mira_osei", "lead designer on the TUI")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Mira Osei", "note": "designer on the web UI"})
    (q,) = body["questions"]
    assert q["answers"] == ["new", "old", "unknown"] and "lead designer on the TUI" in q["question"]
    out = await _typed(eng, "clarify", {"card_id": q["card_id"], "answer": "old"})
    assert out["outcome"] == "withdrawn" and await mcp_server.pending_cards(channel="mcp:agent:codex") == []
    ((ref, why),) = await _audit("card_withdrawn")
    assert ref == q["card_id"] and "claude-code:ken withdrew its own card with `old`" in why
    # `new`: the owner gets the card, with what the agent said
    body = await _typed(eng, "remember", {"kind": "person", "name": "Mira Osei", "note": "designer on the web UI"})
    held = body["questions"][0]["card_id"]
    assert (await _typed(eng, "clarify", {"card_id": held, "answer": "new"}))["outcome"] == "released"
    (card,) = await mcp_server.pending_cards()
    assert card["note"].endswith("says: the new value is true now.")
    (shown,) = await _asks(held)
    assert (shown.body["existing"], shown.body["proposed"]) == ("lead designer on the TUI", "designer on the web UI")
    assert shown.body["note"].endswith("says: the new value is true now.")


async def test_the_owners_own_words_ask_the_owner_at_once(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"},
                        channel="mcp:user", source="web UI", provenance="user")
    assert "questions" not in body
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == body["cards"]


async def test_an_answer_as_the_hold_runs_out_changes_nothing(tmp_path, monkeypatch):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    held = body["questions"][0]["card_id"]
    real = store.get_structured

    async def slow(*a, **kw):                                     # the hold ends while clarify reads the record
        async with db.get_db() as c:
            await c.execute("UPDATE pending SET held_until=? WHERE ask_id=?", (now_ms() - 1, held))
            await c.commit()
        return await real(*a, **kw)
    monkeypatch.setattr(store, "get_structured", slow)
    assert (await _typed(eng, "clarify", {"card_id": held, "answer": "same"}))["outcome"] == "expired"
    assert await _audit("card_clarified") == [] and (await gate.open_ask(held))["held_until"] is not None


async def test_cards_from_before_the_hold_column_still_list(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    async with db.get_db() as conn:                               # a pending table from before held_until
        await conn.executescript(
            "CREATE TABLE pending (ask_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, kind TEXT NOT NULL, "
            "  content TEXT NOT NULL, evidence TEXT, author TEXT NOT NULL, origin TEXT, existing_snapshot TEXT, "
            "  at INTEGER, ask_type TEXT, meta TEXT, action_id TEXT, raised_by TEXT, created_at INTEGER NOT NULL);")
        await conn.execute("INSERT INTO pending (ask_id, conversation_id, kind, content, author, ask_type, action_id, "
                           "created_at) VALUES ('a1', 'main', 'people.mira_osei', 'lead designer', 'codex', 'belief', "
                           "'act1', 30)")
        await conn.commit()
    await db.init_db()
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == ["a1"] and await mcp_server.pending_count() == 1
    assert await gate.cards_for("act1") == ["a1"] and await gate.questions_for("act1") == []
    assert await gate.resolve("a1", approved=False) == "rejected"


async def test_a_newer_card_never_hides_the_card_the_owner_sees(tmp_path):
    await _setup(tmp_path)
    eng = Engine()

    async def differs(proposal, *, message, existing):
        return _judge.conflict("people.mira_osei")
    eng.judge = differs
    await _record("people.mira_osei", "lead designer on the TUI")
    mine = await _typed(eng, "remember", {"kind": "person", "name": "Mira Osei", "note": "designer on the web UI"},
                        channel="mcp:user", source="web UI", provenance="user")
    (shown,) = mine["cards"]
    body = await _typed(eng, "remember", {"kind": "person", "name": "Mira Osei", "note": "design lead of the app"})
    assert "questions" not in body and len(body["cards"]) == 1     # up at once, in the old card's place
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == body["cards"]
    assert (await _asks(shown))[-1].body["replaced_by"] == body["cards"][0]


async def test_a_card_whose_hold_ended_always_reaches_the_outbox(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    held = body["questions"][0]["card_id"]
    assert await gate._unhold(held, live=True)                    # a crash right after the hold ended
    assert await _asks(held) == [] and [c["card_id"] for c in await mcp_server.pending_cards()] == [held]
    await gate.release_expired()                                  # the next sweep posts it
    (shown,) = await _asks(held)
    assert shown.actions and (await gate.open_ask(held))["held_until"] is None
    await gate.release_expired()
    assert len(await _asks(held)) == 1


async def test_a_card_withdrawn_while_it_goes_up_is_closed_at_once(tmp_path, monkeypatch):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    held = body["questions"][0]["card_id"]
    real = bus.append_renderable

    async def append_then_withdrawn(r):                           # a background writer withdraws it meanwhile
        seq = await real(r)
        async with db.get_db() as c:
            await c.execute("DELETE FROM pending WHERE ask_id=?", (held,))
            await c.commit()
        return seq
    monkeypatch.setattr(bus, "append_renderable", append_then_withdrawn)
    await gate.release([held])
    monkeypatch.setattr(bus, "append_renderable", real)
    live, closed = await _asks(held)
    assert live.actions and closed.actions == [] and closed.body["withdrawn"] is True


class Reporter:
    """The reconciler's model: the report names a person Ken may already hold."""
    async def complete(self, system, messages, *, tools=None, **kw):
        await {t.name: t for t in tools or []}["remember_person"].fn(name="Lucas", note="our pilot customer")
        return "noted"


async def test_tell_gives_its_caller_the_questions(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.llm, eng.judge = Reporter(), Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")

    async def pump():
        for _ in range(100):
            await eng.pump_inbox()
            await asyncio.sleep(0.05)
    t = asyncio.create_task(pump())
    try:
        out = json.loads(await mcp_server.tell("Lucas is our pilot customer.", "claude-code:ken", timeout=5))
    finally:
        t.cancel()
    (q,) = out["questions"]
    assert out["cards"] == [] and q["question"] == "Is “Lucas” the same person as “Lucas Tallyhouse”?"
