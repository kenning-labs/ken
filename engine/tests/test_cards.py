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
