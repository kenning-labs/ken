"""Durable text: a typed write of a description (a person, a project, an asset) must say what stays true.
A note that tells how the thing is today is refused as `volatile`: nothing is saved and no card is raised.
Every path runs with a fake judge, so no test calls a model."""
import asyncio
import json

from ken import ask, db, mcp_server, principals
from ken.agents.base import Context
from ken.capabilities import Proposer
from ken.captures import OUTCOME, Captures
from ken.consent.judge import _SYSTEM as JUDGE_SYSTEM
from ken.consent.judge import DURABLE_MIN, Decision, DecisionsJudge, JudgeError, LlmJudge, Verdict
from ken.contracts import (
    VOLATILE,
    Action,
    ActionKind,
    Evidence,
    Proposal,
    Provenance,
    StructuredEntry,
)
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms

TODAY = "The design canvas of the Crumbly app: a canvas with 25 cards."        # a count: how it is today
STAYS = "Crumbly Design is the design of Crumbly's interface: the app screens and their states."


class Says:
    """A judge that keeps every write. To a proposal marked `durable` it gives `durable`: a number, or a
    function of the note. It records each proposal it sees."""
    def __init__(self, durable=None):
        self.durable, self.seen = durable, []

    async def __call__(self, proposal, *, message, existing):
        self.seen.append(proposal)
        said = self.durable(proposal.content) if callable(self.durable) else self.durable
        return Decision(Verdict.KEEP, durable=said if proposal.durable else None)


class Boom:
    async def __call__(self, proposal, *, message, existing):
        raise JudgeError("model down")


class Model:
    """A fake fast-tier model for the LlmJudge: one fixed reply, and the system prompt it got."""
    def __init__(self, reply):
        self.reply, self.system = reply, None

    async def complete(self, system, messages, **_):
        self.system = system
        return self.reply


async def _engine(tmp_path, judge) -> Engine:
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    eng = Engine()
    eng.judge = judge
    return eng


async def _typed(eng, tool, args, **meta) -> dict:
    """One typed write as the engine gets it from an MCP tool: the reply's body."""
    a = Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL, channel="mcp:user",
               text=json.dumps({"tool": tool, "args": args}), meta={"provenance": "agent", **meta}, at=now_ms())
    await bus.append_action(a)
    await eng.pump_inbox()
    return next(r.body for _, r in await bus.read_outbox(bus.MAIN, 0) if r.body.get("reply_to") == a.id)


async def _audit(kind: str) -> list:
    async with db.get_db() as c:
        return await (await c.execute("SELECT ref, reason FROM audit WHERE kind=?", (kind,))).fetchall()


# ── in scope and refused ─────────────────────────────────────────────────────

async def test_a_note_that_tells_today_is_refused_with_no_save_and_no_card(tmp_path):
    eng = await _engine(tmp_path, Says(0.05))
    # as the owner's words and as the agent's: a typed note is the agent's wording in both cases
    for provenance, kind, name in (("user", "asset", "Design canvas"), ("agent", "project", "Crumbly Design"),
                                   ("agent", "person", "Zed Okafor")):
        body = await _typed(eng, "remember", {"kind": kind, "name": name, "note": TODAY}, provenance=provenance)
        assert body["outcome"] == VOLATILE and body["cards"] == []
        assert body["text"] == OUTCOME[VOLATILE] and body["text"].startswith("not saved: this note tells how")
    assert await store.get_structured() == []                       # nothing saved
    assert await mcp_server.pending_cards() == []                   # no card
    rows = await _audit(VOLATILE)
    assert [r["ref"] for r in rows] == ["structured:assets.design_canvas", "structured:projects.crumbly_design",
                                        "structured:people.zed_okafor"]
    assert rows[0]["reason"] == "durable 0.05" and "canvas" not in rows[0]["reason"]   # the answer, never the note


async def test_a_change_to_a_record_is_checked_too_and_the_record_stays(tmp_path):
    eng = await _engine(tmp_path, Says(lambda note: 0.02 if "25 cards" in note else 0.95))
    assert (await _typed(eng, "remember", {"kind": "project", "name": "Crumbly Design", "note": STAYS},
                         provenance="user"))["outcome"] == "applied"
    body = await _typed(eng, "remember", {"kind": "project", "name": "Crumbly Design", "note": TODAY}, provenance="user")
    assert body["outcome"] == VOLATILE and body["cards"] == []
    assert [e.content for e in await store.get_structured("projects.")] == [STAYS]


# ── in scope and kept ────────────────────────────────────────────────────────

async def test_a_note_that_stays_true_goes_on_as_before(tmp_path):
    judge = Says(0.9)
    eng = await _engine(tmp_path, judge)
    mine = await _typed(eng, "remember", {"kind": "project", "name": "Crumbly Design", "note": STAYS}, provenance="user")
    assert mine["outcome"] == "applied" and mine["cards"] == []     # the owner's words: saved at once
    theirs = await _typed(eng, "remember", {"kind": "person", "name": "Tom Brennan", "note": "A co-founder of Crumbly."})
    assert theirs["outcome"] == "pending" and len(theirs["cards"]) == 1     # an agent's words: a card, as before
    assert [p.durable for p in judge.seen] == [True, True]
    assert await _audit(VOLATILE) == []


async def test_the_refusal_needs_a_clear_no(tmp_path):
    eng = await _engine(tmp_path, Says(DURABLE_MIN))                # at the threshold: kept
    body = await _typed(eng, "remember", {"kind": "asset", "name": "Design canvas", "note": TODAY}, provenance="user")
    assert body["outcome"] == "applied"
    assert not Decision(Verdict.KEEP, durable=DURABLE_MIN).volatile and Decision(Verdict.KEEP, durable=DURABLE_MIN - 0.01).volatile
    assert not Decision(Verdict.KEEP).volatile                      # no answer is never a refusal


# ── out of scope and never asked ─────────────────────────────────────────────

async def test_other_kinds_and_other_writes_are_never_asked(tmp_path):
    judge = Says(0.0)                                               # it would refuse every text it is asked about
    eng = await _engine(tmp_path, judge)
    for tool, args in (("remember", {"kind": "fact", "name": "Design canvas", "note": TODAY}),
                       ("remember", {"kind": "preference", "name": "canvas", "note": TODAY}),
                       ("remember", {"kind": "decision", "name": "canvas", "note": "Decided 2026-11-05: 25 cards, v6."}),
                       ("add_task", {"text": "count the 25 cards"}),
                       ("log_event", {"text": "The canvas has 25 cards now, v6 is out."})):
        body = await _typed(eng, tool, args, provenance="user")
        assert body["outcome"] != VOLATILE, (tool, args, body)
    assert len(judge.seen) == 5 and not any(p.durable for p in judge.seen)
    assert await _audit(VOLATILE) == []


async def test_kens_own_turns_and_the_owners_tap_are_not_checked(tmp_path):
    judge = Says(0.0)
    eng = await _engine(tmp_path, judge)
    # the reader of `tell` and the Dreamer's chat build Captures with no `durable`: Ken wrote that text itself
    ctx = Context(conversation_id=bus.MAIN, now=now_ms(), message="tell")
    ctx.propose = Proposer(conversation_id=bus.MAIN, author="reader")
    cap = Captures(ctx, judge=judge, message="tell", evidence=[Evidence(ref="m1", source="user")],
                   provenance=Provenance.USER_INSTRUCTED)
    assert (await cap.remember("project", "Crumbly Design", TODAY)).outcome == "applied"
    # the owner's own tap in the app (inbox_apply sends `own`): not checked
    body = await _typed(eng, "remember", {"kind": "asset", "name": "Design canvas", "note": TODAY},
                        provenance="user", own=True)
    assert body["outcome"] == "applied"
    assert not any(p.durable for p in judge.seen)


async def test_inbox_apply_marks_its_write_as_the_owners_own_and_no_tool_can(tmp_path, monkeypatch):
    await _engine(tmp_path, None)
    sent = []

    async def post(kind, text, *, meta=None, **_):
        sent.append(meta)
        return {"outcome": "applied", "cards": []}
    monkeypatch.setattr(mcp_server, "_post", post)
    await mcp_server.typed("remember", {"kind": "project", "name": "x", "note": "y"}, source="Dreamer", provenance="user")
    await mcp_server.typed("remember", {"kind": "project", "name": "x", "note": "y"}, own=True)
    assert "own" not in sent[0] and sent[1]["own"] is True          # a source tag never sets it
    srv = mcp_server.build_server()
    for tool in await srv.list_tools():                             # no MCP tool takes it as an argument
        assert "own" not in (tool.input_schema.get("properties") or {}), tool.name


# ── the model is down, or gives no answer: the write goes on ─────────────────

async def test_no_model_and_no_answer_keep_the_write(tmp_path):
    eng = await _engine(tmp_path, None)                             # no model configured
    assert (await _typed(eng, "remember", {"kind": "asset", "name": "a", "note": TODAY}, provenance="user"))["outcome"] == "applied"
    eng.judge = Says(None)                                          # asked, no answer
    assert (await _typed(eng, "remember", {"kind": "asset", "name": "b", "note": TODAY}, provenance="user"))["outcome"] == "applied"
    eng.judge = LlmJudge(Model('{"verdict":"keep","target_id":null,"reason":"new"}'))     # no `durable` in the reply
    assert (await _typed(eng, "remember", {"kind": "asset", "name": "c", "note": TODAY}, provenance="user"))["outcome"] == "applied"
    eng.judge = LlmJudge(Model('{"verdict":"keep","durable":"not sure"}'))                # unreadable
    assert (await _typed(eng, "remember", {"kind": "asset", "name": "d", "note": TODAY}, provenance="user"))["outcome"] == "applied"
    assert len(await store.get_structured("assets.")) == 4 and await _audit(VOLATILE) == []


async def test_decisions_outage_with_nothing_to_compare_keeps_the_write(tmp_path):
    class Down:
        label, last_error, calls = "decisions", "timeout", 0

        async def decide(self, questions, evidence):
            self.calls += 1                                         # and no answer (None), as on a timeout
    client = Down()
    eng = await _engine(tmp_path, DecisionsJudge(client))
    body = await _typed(eng, "remember", {"kind": "asset", "name": "Design canvas", "note": TODAY}, provenance="user")
    assert body["outcome"] == "applied" and client.calls == 1


# ── the judge's request ──────────────────────────────────────────────────────

class _Client:
    label, last_error = "decisions", None

    def __init__(self, answers):
        self.answers, self.asked = answers, []

    async def decide(self, questions, evidence):
        self.asked.append(questions)
        return self.answers


async def test_decisions_judge_asks_the_one_question_also_with_nothing_to_compare():
    client = _Client({"durable": {"type": "predicate", "probability": 0.08}})
    judge = DecisionsJudge(client)
    flagged = Proposal(intent="structured:assets.design_canvas", content=TODAY, durable=True)
    d = await judge(flagged, message="", existing=[])
    assert [q["name"] for q in client.asked[0]] == ["durable"] and client.asked[0][0]["type"] == "predicate"
    assert d.verdict is Verdict.KEEP and d.durable == 0.08 and d.volatile and d.reason.endswith("durable 0.08")
    # with entries to compare it rides in the same request as the verdict
    entry = StructuredEntry(id="assets.pricing_sheet", kind="assets.pricing_sheet", subject="you", content="The pricing sheet.",
                            evidence=[], provenance=Provenance.USER_STATED)
    client.answers = {"verdict": {"type": "choice", "choice": "keep", "confidence": 0.9},
                      "grounded": {"type": "predicate", "probability": 0.97},
                      "durable": {"type": "predicate", "probability": 0.91}}
    d = await judge(flagged, message="remember ...", existing=[entry])
    assert [q["name"] for q in client.asked[1]] == ["verdict", "grounded", "durable"] and len(client.asked) == 2
    assert d.durable == 0.91 and not d.volatile and d.reason == "decisions 0.90 grounded 0.97 durable 0.91"


async def test_an_unmarked_proposal_adds_no_question_and_no_call():
    client = _Client({})
    judge = DecisionsJudge(client)
    plain = Proposal(intent="structured:assets.design_canvas", content=TODAY)
    d = await judge(plain, message="", existing=[])                 # as before: nothing to ask, no call
    assert client.asked == [] and d.durable is None and d.reason == "decisions nothing to compare"
    await judge(plain, message="remember ...", existing=[])
    assert [q["name"] for q in client.asked[0]] == ["grounded"]
    model = Model('{"verdict":"keep"}')
    await LlmJudge(model)(plain, message="", existing=[])
    assert model.system == JUDGE_SYSTEM                             # the LLM judge's prompt is as before


async def test_llm_judge_reads_durable_as_true_or_false_only():
    flagged = Proposal(intent="structured:assets.design_canvas", content=TODAY, durable=True)
    model = Model('{"verdict":"keep","target_id":null,"reason":"a count","durable":false}')
    d = await LlmJudge(model)(flagged, message="", existing=[])
    assert d.verdict is Verdict.KEEP and d.durable == 0.0 and d.volatile
    assert '"durable": true or false' in model.system and "When unsure, true." in model.system
    assert (await LlmJudge(Model('{"verdict":"keep","durable":true}'))(flagged, message="", existing=[])).durable == 1.0
    for said in ('"no"', "0", "null", '"false"'):
        d = await LlmJudge(Model(f'{{"verdict":"keep","durable":{said}}}'))(flagged, message="", existing=[])
        assert d.durable is None and not d.volatile


# ── hydrate ──────────────────────────────────────────────────────────────────

ITEMS = [{"kind": "person", "name": "Tom Brennan", "note": "A co-founder of Crumbly."},
         {"kind": "asset", "name": "Design canvas", "note": TODAY},
         {"kind": "preference", "name": "canvas", "note": "The user wants 25 cards on a canvas, v6."}]


async def test_hydrate_leaves_a_volatile_item_out_of_the_batch_card(tmp_path):
    judge = Says(lambda note: 0.02 if "25 cards" in note else 0.95)
    eng = await _engine(tmp_path, judge)
    body = await _typed(eng, "hydrate", {"items": ITEMS})
    assert body["outcome"] == "pending" and len(body["cards"]) == 1
    assert f"- Design canvas: {OUTCOME[VOLATILE]}" in body["text"] and "2 new on one card" in body["text"]
    (card,) = await mcp_server.pending_cards()
    assert [i["name"] for i in card["items"]] == ["Tom Brennan", "canvas"]
    # only the two descriptions were asked, each with nothing to compare; the preference never
    assert sorted(p.intent for p in judge.seen) == ["structured:assets.design_canvas", "structured:people.tom_brennan"]
    assert all(p.durable for p in judge.seen)
    assert [r["ref"] for r in await _audit(VOLATILE)] == ["structured:assets.design_canvas"]


async def test_hydrate_with_only_volatile_items_answers_volatile_and_raises_no_card(tmp_path):
    eng = await _engine(tmp_path, Says(0.0))
    body = await _typed(eng, "hydrate", {"items": [{"kind": "asset", "name": "Design canvas", "note": TODAY},
                                                   {"kind": "project", "name": "Larder rollout", "note": "It is 70% done."}]})
    assert body["outcome"] == VOLATILE and body["cards"] == [] and body["text"].count("not saved: this note") == 2
    assert await mcp_server.pending_cards() == [] and await store.get_structured() == []


async def test_hydrate_keeps_every_item_when_the_judge_is_down_or_absent(tmp_path):
    eng = await _engine(tmp_path, Boom())
    body = await _typed(eng, "hydrate", {"items": ITEMS})
    assert body["outcome"] == "pending" and "3 new on one card" in body["text"]
    eng.judge = None
    body = await _typed(eng, "hydrate", {"items": [{"kind": "project", "name": "Larder rollout", "note": "It is 70% done."}]})
    assert body["outcome"] == "pending" and "1 new on one card" in body["text"]


async def test_hydrate_into_a_filled_kind_is_checked_like_remember(tmp_path):
    eng = await _engine(tmp_path, Says(lambda note: 0.02 if "25 cards" in note else 0.95))
    assert (await _typed(eng, "remember", {"kind": "asset", "name": "Pricing sheet", "note": "The pricing sheet."},
                         provenance="user"))["outcome"] == "applied"
    body = await _typed(eng, "hydrate", {"items": [ITEMS[1]]})
    assert body["outcome"] == VOLATILE and body["cards"] == [] and f"- Design canvas: {OUTCOME[VOLATILE]}" in body["text"]
    assert [e.kind for e in await store.get_structured("assets.")] == ["assets.pricing_sheet"]


# ── what the MCP caller gets ─────────────────────────────────────────────────

async def _call(eng, who, tool: str, **args) -> dict:
    """One MCP tool call as `who` (principal id, channel), while the engine applies what it posts."""
    done = asyncio.Event()

    async def pump():
        while not done.is_set():
            await eng.pump_inbox()
            await asyncio.sleep(0.02)
    task = asyncio.create_task(pump())
    tok, ptok = mcp_server._CALLER.set(who[1]), mcp_server._PRINCIPAL.set(await principals.resolve(who[0]))
    try:
        res = await mcp_server.build_server().call_tool(tool, args)
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)
        done.set()
        await task
    return json.loads(res.content[0].text if getattr(res, "content", None) else str(res))


async def test_the_mcp_caller_gets_the_outcome_and_what_to_do(tmp_path):
    eng = await _engine(tmp_path, Says(0.05))
    out = await _call(eng, ("owner", "mcp:user"), "remember", kind="asset", name="Design canvas", note=TODAY,
                      provenance="user", source="claude.ai")
    text = ("not saved: this note tells how the thing is today (a count, a version, a list of contents or a state). "
            "Send it again with only what stays true: what the thing is, why it matters, where to look. "
            "Or send the facts with tell() and Ken writes the record.")
    assert out == {"text": text, "outcome": "volatile", "cards": [],
                   "result": [{"tool": "remember", "outcome": "volatile", "text": text}]}
    assert len(text) <= 300                                         # Ask shows its model the first 300 characters
    # an agent that may only propose reads no record, but it reads why its own note was refused
    await principals.add("notes", ["propose"])
    out = await _call(eng, ("notes", "mcp:agent:notes"), "remember", kind="project", name="Crumbly Design", note=TODAY)
    assert out == {"outcome": "volatile", "cards": [], "text": text}
    assert await store.get_structured() == [] and await mcp_server.pending_cards() == []


async def test_the_rule_is_in_what_every_mcp_client_reads(tmp_path):
    srv = mcp_server.build_server()
    assert f"is refused as {VOLATILE}" in srv.instructions and "never tells how the thing is today" in srv.instructions
    tools = {t.name: t.description for t in await srv.list_tools()}
    assert f"refused as `{VOLATILE}`" in tools["remember"] and "never how it is today" in tools["hydrate"]
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    plan = json.loads(await mcp_server.hydrate())
    assert "It never tells how the thing is today" in plan["send"] and "where it stands" not in json.dumps(plan)


def test_ask_shows_a_refused_note_as_not_done():
    r = ask._receipt({"outcome": VOLATILE, "text": OUTCOME[VOLATILE]}, "remember")
    assert r["ok"] is False and r["text"].endswith("not done") and r["said"] == OUTCOME[VOLATILE]
