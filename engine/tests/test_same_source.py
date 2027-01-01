"""One source, one open card per thing; and the agent answers Ken's questions about its own writes first.

- A newer card from the same caller and source (`tell(source=...)`) withdraws the older open card the judge
  names as the same commitment or event: the owner sees only the newest, and an audit row says why.
- A question card (is it the same record? which value is true now?) raised by an agent's write waits for that
  agent first (ask-back): its answer carries `questions`, `clarify` answers them, and only what the agent cannot
  answer (unknown, no answer in time) shows to the owner.
"""
import json

from ken import db, mcp_server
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
    (tmp_path / "config.yaml").write_text("http:\n  agent_tokens: {codex: t1, coder: t2}\n")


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


# ── ask-back ─────────────────────────────────────────────────────────────────────────

async def test_an_agents_identity_question_waits_for_the_agent_first(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery; our pilot customer")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    assert body["outcome"] == "conflict" and len(body["cards"]) == 1
    (q,) = body["questions"]
    assert q["card_id"] == body["cards"][0] and q["answers"] == ["same", "different", "unknown"]
    assert q["question"] == "Is “Lucas” the same person as “Lucas Tallyhouse”?"
    assert await mcp_server.pending_cards() == [] and await mcp_server.pending_count() == 0
    assert [c["card_id"] for c in await mcp_server.pending_cards(channel="mcp:agent:codex")] == body["cards"]
    # only the agent that raised it answers, and only with one of the answers
    other = await _typed(eng, "clarify", {"card_id": q["card_id"], "answer": "same"}, channel="mcp:agent:coder")
    assert other["outcome"] == "no_such_card"
    assert (await _typed(eng, "clarify", {"card_id": q["card_id"], "answer": "maybe"}))["outcome"] == "invalid"
    # the same record, and the note adds nothing to it: no card, nothing written
    out = await _typed(eng, "clarify", {"card_id": q["card_id"], "answer": "same"})
    assert out["outcome"] == "collapsed" and out.get("questions") is None
    assert await mcp_server.pending_cards(channel="mcp:agent:codex") == []
    assert [e.kind for e in await store.get_structured("people.")] == ["people.lucas_tallyhouse"]


async def test_same_with_news_and_different_go_to_the_owner_as_one_clear_card(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    out = await _typed(eng, "clarify", {"card_id": body["cards"][0], "answer": "same"})
    assert out["outcome"] == "released"
    (card,) = await mcp_server.pending_cards()
    assert card["card_id"] == body["cards"][0] and card["note"].endswith("claude-code:ken says: it is the same record.")
    # answered once: not a question any more
    assert (await _typed(eng, "clarify", {"card_id": card["card_id"], "answer": "different"}))["outcome"] == "expired"
    await gate.resolve(card["card_id"], approved=False)        # not the same: the owner's No asks it again as new
    async with db.get_db() as c:
        await c.execute("DELETE FROM pending")
        await c.commit()
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    out = await _typed(eng, "clarify", {"card_id": body["cards"][0], "answer": "different"})
    assert out["outcome"] == "released" and len(out["cards"]) == 1
    (card,) = await mcp_server.pending_cards()
    assert card["kind"] == "people.lucas" and card["type"] == "belief" and card["card_id"] == out["cards"][0]
    assert await gate.resolve(card["card_id"], approved=True) == "applied"
    assert "people.lucas" in {e.kind for e in await store.get_structured("people.")}


async def test_a_question_no_one_answers_shows_to_the_owner_after_the_limit(tmp_path, monkeypatch):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    monkeypatch.setenv("KEN_NOW", "2099-01-05T10:00")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"})
    assert await mcp_server.pending_cards() == []
    monkeypatch.setenv("KEN_NOW", "2099-01-05T10:11")
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == body["cards"]
    out = await _typed(eng, "clarify", {"card_id": body["cards"][0], "answer": "same"})
    assert out["outcome"] == "expired"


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
    # `new`: the owner gets the card, with what the agent said
    body = await _typed(eng, "remember", {"kind": "person", "name": "Mira Osei", "note": "designer on the web UI"})
    assert (await _typed(eng, "clarify", {"card_id": body["cards"][0], "answer": "new"}))["outcome"] == "released"
    (card,) = await mcp_server.pending_cards()
    assert card["note"].endswith("says: the new value is true now.")


async def test_the_owners_own_words_ask_the_owner_at_once(tmp_path):
    await _setup(tmp_path)
    eng = Engine()
    eng.judge = Judge()
    await _record("people.lucas_tallyhouse", "runs the Tallyhouse bakery")
    body = await _typed(eng, "remember", {"kind": "person", "name": "Lucas", "note": "our pilot customer"},
                        channel="mcp:user", source="web UI", provenance="user")
    assert "questions" not in body
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == body["cards"]
