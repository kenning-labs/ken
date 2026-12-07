"""Read and write scopes, row by row: a caller with `read:<kind>` sees only those kinds in every
read, a scoped caller gets only the outcome and the card ids of a write, `propose:<kind>` is
checked in the engine for typed writes and for reconcile(), and reads by callers other than the
owner are logged."""
import json

import httpx
import pytest

from ken import db, mcp_server, principals
from ken.agents.assistant import reconcile
from ken.contracts import Action, ActionKind, Evidence, Proposal, Provenance, StructuredEntry
from ken.conversation import bus
from ken.engine import Engine, reconcile_context
from ken.memory import store
from ken.util import new_id, now_ms

CODER = principals.Principal("coder", frozenset({"read:tasks", "propose:tasks"}))
PEOPLE = principals.Principal("hr", frozenset({"read:people"}))


async def _world(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    for kind, content in (("people.ruth", "Ruth: the designer on the launch"),
                          ("projects.launch", "the spring launch; budget 18k"),
                          ("preferences.hours", "no meetings before 10")):
        await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject="", content=content,
                                                      provenance=Provenance.USER_STATED), change_note="seed")
    tid, _ = await store.add_task("send Ruth the launch notes", Provenance.USER_STATED,
                                  evidence=[Evidence(ref="seed", source="seed")])
    from ken.consent import gate
    await gate.apply(Proposal(intent="event", content="met Ruth about the launch", at=now_ms() - 3_600_000,
                              provenance=Provenance.USER_STATED), conversation_id=bus.MAIN, author="ken")
    return tid


async def _as(p, tool, **args):
    srv = mcp_server.build_server()
    tok, ptok = mcp_server._CALLER.set(p.channel), mcp_server._PRINCIPAL.set(p)
    try:
        res = await srv.call_tool(tool, args)
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)
    text = res.content[0].text if getattr(res, "content", None) else str(res)
    try:
        return json.loads(text)
    except ValueError:
        return text


async def test_a_task_reader_sees_tasks_and_nothing_of_other_kinds(tmp_path):
    tid = await _world(tmp_path)
    assert [t["id"] for t in (await _as(CODER, "tasks"))["tasks"]] == [tid]
    w = await _as(CODER, "world")
    assert w["people"] == [] and w["projects"] == [] and w["preferences"] == [] and w["assets"] == []
    f = await _as(CODER, "find", query="launch Ruth")
    assert [t["id"] for t in f["tasks"]] == [tid] and f["beliefs"] == [] and f["events"] == []
    assert (await _as(CODER, "who_is", name="Ruth"))["known"] is False
    ctx = await _as(CODER, "get_context", task_id=tid)
    assert ctx["related"] == [] and ctx["events"] == [] and ctx["last_report"] is None
    for tool, args in (("events", {}), ("inbox", {}), ("chat_history", {"source": "x"})):
        assert (await _as(CODER, tool, **args))["outcome"] == "forbidden", tool


async def test_a_people_reader_sees_people_and_no_tasks_projects_or_events(tmp_path):
    await _world(tmp_path)
    w = await _as(PEOPLE, "world")
    assert [r["name"].lower() for r in w["people"]] == ["ruth"] and w["people"][0]["tasks"] == []
    assert w["projects"] == [] and w["people"][0]["open"] == 0
    who = await _as(PEOPLE, "who_is", name="Ruth")
    assert who["known"] is True and who["mentions"] == [] and who["links"] == []
    assert (await _as(PEOPLE, "who_is", name="launch"))["known"] is False
    assert (await _as(PEOPLE, "tasks"))["outcome"] == "forbidden"
    assert [b["kind"] for b in (await _as(PEOPLE, "find", query="Ruth launch"))["beliefs"]] == ["people.ruth"]


async def test_a_scoped_caller_gets_only_the_outcome_and_the_cards_of_a_write(tmp_path, monkeypatch):
    await _world(tmp_path)

    async def answered(kind, text, **kw):
        return {"text": "Ruth (the designer) is on it", "outcome": "pending", "cards": ["c1"], "result": [{"text": "x"}]}
    monkeypatch.setattr(mcp_server, "_post", answered)
    assert await _as(CODER, "tell", text="done with the notes") == {"outcome": "pending", "cards": ["c1"]}
    assert await _as(CODER, "add_task", text="review the notes") == {"outcome": "pending", "cards": ["c1"]}
    full = principals.Principal("agent", principals.AGENT_RIGHTS)
    assert (await _as(full, "tell", text="done"))["text"] == "Ruth (the designer) is on it"
    token, _ = await principals.add("coder", sorted(CODER.rights))
    app = mcp_server.http_app(None)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        r = await c.post("/", headers={"authorization": f"Bearer {token}"}, content=b"done")
    assert r.text == "outcome: pending; cards: c1"


async def _engine_write(tool, args, principal_id):
    a = Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL, channel=f"mcp:agent:{principal_id}",
               text=json.dumps({"tool": tool, "args": args}), at=now_ms(), principal=principal_id)
    await bus.append_action(a)
    await Engine().pump_inbox()
    return next(r.body for _, r in await bus.read_outbox(bus.MAIN, 0) if r.body.get("reply_to") == a.id)


async def test_propose_kinds_are_checked_in_the_engine(tmp_path):
    await _world(tmp_path)
    await principals.add("coder", sorted(CODER.rights))
    assert (await _engine_write("add_task", {"text": "review the notes"}, "coder"))["outcome"] == "pending"
    assert (await _engine_write("log_event", {"text": "shipped"}, "coder"))["outcome"] == "forbidden"
    assert (await _engine_write("remember", {"kind": "person", "name": "Sam", "note": "a friend"}, "coder"))["outcome"] == "forbidden"
    assert (await _engine_write("add_task", {"text": "x"}, "ghost"))["outcome"] == "forbidden"     # no such principal


class _Calls:
    def __init__(self, calls):
        self.calls = calls

    async def complete(self, system, messages, *, tools=None):
        specs = {t.name: t for t in tools or []}
        for name, args in self.calls:
            await specs[name].fn(**args)
        return "done"


async def test_reconcile_writes_only_the_kinds_its_caller_may_propose(tmp_path):
    await _world(tmp_path)
    ctx = await reconcile_context(bus.MAIN, "(via coder) notes sent; Sam is the new reviewer", "act-1")
    ctx.principal, ctx.provenance = CODER, Provenance.WORLD
    out = await reconcile(ctx, llm=_Calls([("remember_person", {"name": "Sam", "note": "the new reviewer"}),
                                          ("add_task", {"text": "send Sam the notes"})]))
    got = {r["tool"]: r["outcome"] for r in out.body["result"]}
    assert got["remember_person"] == "forbidden" and got["add_task"] != "forbidden"


async def test_reads_by_other_callers_are_logged_and_old_rows_go(tmp_path):
    await _world(tmp_path)
    async with db.get_db() as c:
        await c.execute("INSERT INTO read_log (principal, what, args, at) VALUES ('old', 'tasks', '{}', 1)")
        await c.commit()
    await _as(CODER, "tasks", filter="launch")
    await _as(principals.OWNER, "tasks")
    async with db.get_db() as c:
        rows = [dict(r) for r in await (await c.execute("SELECT principal, what, args FROM read_log")).fetchall()]
    assert [(r["principal"], r["what"]) for r in rows] == [("coder", "tasks")]      # the old row went; the owner is not logged
    assert json.loads(rows[0]["args"])["filter"] == "launch"


@pytest.mark.parametrize("right", ["read:any", "propose:any"])
def test_any_kind_cannot_be_granted(right):
    assert not principals.valid_right(right)
