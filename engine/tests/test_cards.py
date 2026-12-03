"""The card API: cards (list), card (one), answer (decide, then the card as it stands)."""
import asyncio
import json

from ken import db, mcp_server, principals
from ken.contracts import Action, ActionKind
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms

OWNER = ("owner", "mcp:user")
CODER = ("coder", "mcp:agent:coder")
WRITER = ("writer", "mcp:agent:writer")


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    for name in ("coder", "writer"):
        await principals.add(name, ["read", "propose"])


async def _send(who, tool: str, **args) -> None:
    await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL, channel=who[1],
                                   text=json.dumps({"tool": tool, "args": args}), at=now_ms(), principal=who[0]))
    await Engine().pump_inbox()


async def _call(who, tool: str, **args) -> dict:
    """One MCP tool call as `who`, through its rights check, while an engine applies what it posts."""
    eng, done = Engine(), asyncio.Event()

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


async def test_a_card_answered_through_the_card_api_is_closed(tmp_path):
    """The T1 check."""
    await _setup(tmp_path)
    await _send(CODER, "add_task", text="draft the post")
    (open_card,) = (await _call(OWNER, "cards"))["cards"]
    assert open_card["status"] == "open" and open_card["title"]
    cid = open_card["card_id"]
    assert (await _call(OWNER, "card", card_id=cid))["status"] == "open"

    out = await _call(OWNER, "answer", card_id=cid, approved=True)
    assert out["outcome"] == "applied"
    closed = out["card"]
    assert (closed["status"], closed["answer"]) == ("answered", "yes")
    assert [(c["entry"], c["change"]) for c in closed["changes"]] == [("draft the post", "created")]
    assert (await _call(OWNER, "cards"))["cards"] == []                             # no longer open
    assert [c["card_id"] for c in (await _call(OWNER, "cards", status="answered"))["cards"]] == [cid]
    assert await _call(OWNER, "card", card_id=cid) == closed
    assert [t.text for t in await store.open_tasks()] == ["draft the post"]
    assert (await _call(OWNER, "answer", card_id=cid, approved=True))["outcome"] == "no_such_card"


async def test_an_agent_sees_only_its_own_cards_and_cannot_answer(tmp_path):
    await _setup(tmp_path)
    await _send(CODER, "add_task", text="draft the post")
    await _send(WRITER, "add_task", text="write the thread")
    mine, theirs = [c["card_id"] for c in (await _call(OWNER, "cards"))["cards"]]
    assert [c["card_id"] for c in (await _call(CODER, "cards", status="all"))["cards"]] == [mine]
    assert (await _call(CODER, "card", card_id=theirs))["outcome"] == "no_such_card"
    assert (await _call(CODER, "answer", card_id=mine, approved=True))["outcome"] == "forbidden"
    await _call(OWNER, "answer", card_id=theirs, approved=False)
    assert (await _call(CODER, "cards", status="answered"))["cards"] == []         # the writer's answer is not the coder's
    (no,) = (await _call(WRITER, "cards", status="answered"))["cards"]
    assert (no["card_id"], no["answer"]) == (theirs, "no")
    assert (await _call(WRITER, "card", card_id=theirs))["changes"] == []          # a no changes nothing


async def _answered_rows(n: int, kind=lambda i: f"task:t{i}", step: int = 60_000) -> list[str]:
    """`n` answers as the gate stores them (card_outcome audit rows), one each `step` ms, oldest first."""
    ids, now = [new_id() for _ in range(n)], now_ms()
    async with db.get_db() as c:
        for i, cid in enumerate(ids):
            await c.execute("INSERT INTO audit (id, kind, ref, reason, at) VALUES (?, 'card_outcome', ?, ?, ?)", (
                new_id(), cid, json.dumps({"author": "kip", "ask_type": "task", "outcome": "approved", "kind": kind(i),
                                           "channel": "mcp:user"}), now - 60_000 - (n - i) * step))
        await c.commit()
    return ids


async def test_card_refuses_an_id_that_is_not_a_card_and_caps_its_changes(tmp_path, monkeypatch):
    await _setup(tmp_path)
    await _send(CODER, "add_task", text="draft the post")
    await _send(CODER, "add_task", text="write the thread")
    first, second = [c["card_id"] for c in (await _call(OWNER, "cards"))["cards"]]
    await _call(OWNER, "answer", card_id=first, approved=True)
    for bad in ("", " ", "x" * 300, "%"):
        assert "error" in await _call(OWNER, "card", card_id=bad)                     # never the newest card
    monkeypatch.setattr(mcp_server, "CARD_CHANGES_MAX", 0)
    out = await _call(OWNER, "card", card_id=first)
    assert (out["changes"], out["more"]) == ([], True)
    assert (await _call(OWNER, "card", card_id=second))["status"] == "open"


async def _pages(**args) -> list[str]:
    seen = []
    for _ in range(5):
        page = await _call(OWNER, "cards", status="answered", since="2000-01-01", **args)
        seen += [c["card_id"] for c in page["cards"]]
        if "next" not in page:
            return seen
        args["before"] = page["next"]
    raise AssertionError("next never ends")


async def test_cards_pages_back_to_the_oldest_answer(tmp_path):
    await _setup(tmp_path)
    ids = await _answered_rows(205)
    assert await _pages() == ids[::-1]                                              # c000 is reachable


async def test_cards_pages_on_when_more_answers_than_a_page_share_one_ms(tmp_path):
    await _setup(tmp_path)
    ids = await _answered_rows(205, step=0)
    assert sorted(await _pages()) == sorted(ids)
    assert "error" in await _call(OWNER, "cards", status="answered", before="9" * 40)


async def test_answer_shows_the_card_only_to_a_caller_that_may_read_it(tmp_path):
    await _setup(tmp_path)
    await principals.add("panel", ["decide"])
    await _send(CODER, "add_task", text="draft the post")
    (cid,) = [c["card_id"] for c in (await _call(OWNER, "cards"))["cards"]]
    secret = "pay card 4111 1111 1111 1111"
    out = await _call(("panel", "mcp:agent:panel"), "answer", card_id=cid, approved=True, edited=secret)
    assert out["outcome"] == "secret_blocked" and "card" not in out and "draft the post" not in json.dumps(out)
    out = await _call(OWNER, "answer", card_id=cid, approved=False, edited=secret)
    assert out["card"]["status"] == "open" and out["card"]["question"] == "draft the post"


async def test_cards_show_only_the_kinds_the_caller_may_read(tmp_path):
    await _setup(tmp_path)
    await principals.add("tasker", ["read:tasks", "decide"])
    task, person = await _answered_rows(2, kind=lambda i: ("task:draft the post", "people.ruth_okafor")[i])
    tasker = ("tasker", "mcp:agent:tasker")
    assert [c["card_id"] for c in (await _call(tasker, "cards", status="answered"))["cards"]] == [task]
    assert (await _call(tasker, "card", card_id=person))["outcome"] == "no_such_card"
    assert (await _call(OWNER, "card", card_id=person))["about"] == "people.ruth_okafor"


async def test_a_restaled_answer_names_the_fresh_card_and_returns_no_old_one(tmp_path):
    from ken.agents import Proposal
    from ken.consent import gate, judge
    from ken.contracts import StructuredEntry
    await _setup(tmp_path)
    kind = "facts.dentist"
    await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject="you", content="Dr Smith"), change_note="seed")

    async def conflict(proposal, *, message, existing):
        return judge.conflict(kind)
    await gate.apply(Proposal(intent=f"structured:{kind}", content="Dr Jones"), conversation_id=bus.MAIN,
                     author="kip", judge=conflict, message="my dentist is Dr Jones")
    (cid,) = [c["card_id"] for c in (await _call(OWNER, "cards"))["cards"]]
    await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject="you", content="Dr Brown"), change_note="moved")
    out = await _call(OWNER, "answer", card_id=cid, approved=True)
    assert out["outcome"] == "restaled" and "card" not in out
    assert [c["card_id"] for c in (await _call(OWNER, "cards"))["cards"]] == out["cards"] != [cid]


async def test_an_answered_card_keeps_what_the_open_card_said_about_its_raiser(tmp_path):
    await _setup(tmp_path)
    await _call(CODER, "add_task", text="draft the post", ref="https://github.com/acme/app/pull/7")
    (opened,) = (await _call(OWNER, "cards"))["cards"]
    closed = (await _call(OWNER, "answer", card_id=opened["card_id"], approved=True))["card"]
    keys = ("raised_by", "who", "title", "evidence")
    assert {k: closed[k] for k in keys} == {k: opened[k] for k in keys}
    assert opened["evidence"] and opened["who"] == "coder"
