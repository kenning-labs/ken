"""Ask in the engine: the owner's chat with Ken. A turn runs the agent loop over the engine's own tools,
then the data contracts and a Jev choice pick its message type; text is the fallback. No network: a fake
model and an httpx.MockTransport for Jev."""
import asyncio
import json

import httpx
import pytest

from ken import ask, db, mcp_server, principals
from ken.consent import gate
from ken.contracts import Evidence, Proposal, Provenance
from ken.conversation import bus
from ken.decisions import Jev
from ken.engine import Engine
from ken.memory import store

OWNER = {"authorization": "Bearer owner-secret"}
AGENT = {"authorization": "Bearer agent-secret"}


class FakeLLM:
    """Calls the scripted tools in order, then answers `reply`. `hold`: waits for it after the calls."""

    def __init__(self, reply="", calls=(), hold=None):
        self.reply, self.calls, self.hold, self.seen = reply, list(calls), hold, []

    async def complete(self, system, messages, *, tools=None, max_hops=8):
        self.seen.append({"system": system, "messages": messages, "tools": [t.name for t in tools or []]})
        by = {t.name: t for t in tools or []}
        for name, args in self.calls:
            await by[name].fn(**args)
        if self.hold:
            await self.hold.wait()
        return self.reply


def _jev(answer):
    """A Jev client on a MockTransport: `answer` = its message_type answer, or an HTTP status."""
    seen = []

    def respond(request):
        seen.append(json.loads(request.content))
        if isinstance(answer, int):
            return httpx.Response(answer, json={"detail": "down"})
        return httpx.Response(200, json={"answers": {"message_type": answer}})
    return Jev("ts-test", transport=httpx.MockTransport(respond)), seen


def _options(seen) -> list[str]:
    return list(seen[-1]["questions"]["message_type"]["criteria"])


@pytest.fixture
async def client(tmp_path, monkeypatch):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    monkeypatch.setattr(ask, "_decisions", lambda: None)
    app = mcp_server.http_app("owner-secret", agent_tokens={"agents": "agent-secret"})
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        yield c
    assert not ask._RUNNING                       # every test ends with no turn working


def _use(monkeypatch, llm, jev=None):
    monkeypatch.setattr(ask, "_llm", lambda: llm)
    monkeypatch.setattr(ask, "_decisions", lambda: jev)


async def _ask(c, headers=OWNER, **body) -> dict:
    """Start a turn and poll it until it ends."""
    r = await c.post("/turns", headers=headers, json=body)
    assert r.status_code == 202, r.text
    assert r.json()["status"] == "working"
    return await _done(c, r.json()["turn_id"])


async def _done(c, turn_id) -> dict:
    for _ in range(300):
        t = (await c.get(f"/turns/{turn_id}", headers=OWNER)).json()
        if t["status"] != "working":
            return t
        await asyncio.sleep(0.02)
    raise AssertionError("the turn never ended")


async def _tasks(*texts, project=None):
    for t in texts:
        await store.add_task(t, Provenance.USER_STATED, project=project)


async def test_a_text_answer_needs_no_jev(client, monkeypatch):
    jev, seen = _jev({"choice": "table", "confidence": 0.9})
    _use(monkeypatch, FakeLLM("Hello. I keep your commitments.\n\nAsk me what is due."), jev)
    t = await _ask(client, text="hi")
    assert (t["status"], t["type"], t["data"], t["jev"]) == ("done", "text", None, None)
    assert t["lead"] == "Hello. I keep your commitments." and t["more"] == ["Ask me what is due."]
    assert t["thread"] == "chat" and t["steps"] == [] and seen == []      # one option: no call to Jev


async def test_jev_picks_a_table_filled_from_the_tool_results(client, monkeypatch):
    await _tasks("send the deck to Mira", "book the venue", "draft the agenda")
    jev, seen = _jev({"choice": "table", "confidence": 0.91})
    llm = FakeLLM("You have 3 open commitments.", calls=[("tasks", {})])
    _use(monkeypatch, llm, jev)
    t = await _ask(client, text="what is open?")
    assert t["type"] == "table" and t["jev"] == {"pick": "table", "confidence": 0.91, "by": "jev",
                                                   "options": ["text", "table"]}
    assert t["data"]["of"] == "commitments"
    assert sorted(r["name"] for r in t["data"]["rows"]) == ["book the venue", "draft the agenda", "send the deck to Mira"]
    assert all(r["kind"] == "commitment" and r["id"] for r in t["data"]["rows"])   # refs for peeks
    assert len(t["sources"]) == 3 and "evidence" not in json.dumps(t["data"])
    assert t["steps"] == [{"tool": "tasks", "title": "List tasks", "write": False}]
    q = seen[0]
    assert _options(seen) == ["text", "table"] and q["state"]["question"] == "what is open?"
    assert q["state"]["found"] == {"commitment": 3}
    assert "tell" not in llm.seen[0]["tools"] and "hydrate" not in llm.seen[0]["tools"]   # the gateway's SKIP


async def test_low_confidence_falls_back_to_text_and_keeps_the_pick(client, monkeypatch):
    await _tasks("send the deck to Mira", "book the venue", "draft the agenda")
    jev, _ = _jev({"choice": "table", "confidence": 0.4})
    _use(monkeypatch, FakeLLM("Three things are open.", calls=[("tasks", {})]), jev)
    t = await _ask(client, text="what is open?")
    assert (t["type"], t["data"]) == ("text", None)
    assert t["jev"]["pick"] == "table" and t["jev"]["confidence"] == 0.4      # graded by a thumb later
    assert ask.JEV_MIN > 0.4


async def test_a_jev_error_falls_back_to_text(client, monkeypatch):
    await _tasks("send the deck to Mira", "book the venue", "draft the agenda")
    jev, seen = _jev(500)
    _use(monkeypatch, FakeLLM("Three things are open.", calls=[("tasks", {})]), jev)
    t = await _ask(client, text="what is open?")
    assert (t["status"], t["type"], t["data"], t["jev"]) == ("done", "text", None, None) and len(seen) == 1


async def test_a_contract_drops_a_type_its_results_cannot_fill(client, monkeypatch):
    await store.upsert_structured(ken_project(), change_note="seed")
    await _tasks("book the venue", "draft the agenda", project="projects.atlas")    # 2 rows: no table, no group
    jev, seen = _jev({"choice": "table", "confidence": 0.95})                     # a dropped type: never shown
    _use(monkeypatch, FakeLLM("Atlas has 2 open commitments.", calls=[("tasks", {})]), jev)
    t = await _ask(client, text="how far along is Atlas?")
    assert _options(seen) == ["text", "progress"] and t["type"] == "text" and t["jev"] is None
    jev, seen = _jev({"choice": "progress", "confidence": 0.88})
    _use(monkeypatch, FakeLLM("Atlas has 2 open commitments.", calls=[("tasks", {})]), jev)
    t = await _ask(client, text="how far along is Atlas?")
    assert t["type"] == "progress"
    data = t["data"]
    assert data["project"] == {"kind": "project", "name": "atlas"} and (data["open"], data["done"]) == (2, 0)
    assert data["next"]["kind"] == "commitment"


def ken_project():
    from ken.contracts import StructuredEntry
    from ken.util import new_id, now_ms
    return StructuredEntry(id=new_id(), kind="projects.atlas", subject="atlas", content="The Atlas launch.",
                           provenance=Provenance.USER_STATED, updated_at=now_ms())


async def test_code_shows_choice_and_none_without_jev():
    client, seen = _jev({"choice": "text", "confidence": 0.9})
    unsure = [("who_is", {"name": "Al", "known": False, "similar": ["Al Brandt", "Al Okafor"]})]
    assert await ask.pick(client, "who is Al?", "Which Al?", unsure) == (
        "choice", {"options": [{"name": "Al Brandt"}, {"name": "Al Okafor"}]}, None)
    empty = [("find", {"beliefs": [], "tasks": [], "events": []}), ("tasks", {"tasks": []})]
    kind, data, jev = await ask.pick(client, "the boat?", "Ken has nothing on a boat.", empty)
    assert (kind, data["searched"], jev) == ("none", ["find", "tasks"], None) and seen == []
    # a write in the turn: not "nothing found"
    assert (await ask.pick(None, "add it", "Added.", [*empty, ("add_task", {"outcome": "applied"})]))[0] == "text"


async def test_each_contract_keeps_only_the_types_its_results_fill():
    class Stub:
        label = "jev"

        def __init__(self):
            self.options = []

        async def decide(self, questions, state):
            self.options.append([c["value"] for c in questions[0]["choices"]])
            return {"message_type": {"type": "choice", "choice": "person", "confidence": 0.8}}
    rows = [{"id": f"t{i}", "text": f"task {i}", "owner": o, "lane": "today", "project": None}
            for i, o in enumerate(["Mira", "Mira", None])]
    mira = {"name": "mira", "kind": "person", "known": True, "note": "Mira runs the print shop.", "url": "https://x.example",
            "links": [{"rel": "member", "name": "atlas", "kind": "project", "text": "mira is a member of atlas"}],
            "history": [{"when": "2026-12-01T10:00", "who": "owner", "by": "owner", "what": "updated", "was": "Mira prints."}]}
    stub = Stub()
    kind, data, jev = await ask.pick(stub, "what does Mira do?", "Mira runs the print shop.",
                                     [("tasks", {"tasks": rows}), ("who_is", mira)])
    assert stub.options == [["text", "person", "table", "diff", "group"]]
    assert (kind, jev["pick"]) == ("person", "person") and [c["id"] for c in data["commitments"]] == ["t0", "t1"]
    assert data["links"] == [{"kind": "project", "name": "atlas", "rel": "member"}] and "url" not in json.dumps(data)
    changes = [{"entry": "atlas", "kind": "projects", "change": "updated", "who": "owner", "by": "owner", "at": f"2026-12-0{d}T09:00"}
               for d in (1, 2, 3)]
    await ask.pick(stub, "what changed this week?", "Atlas changed 3 times.", [("changes", {"changes": changes})])
    assert stub.options[-1] == ["text", "table", "chart", "timeline"]


async def test_a_thumb_is_stored_with_jevs_pick(client, monkeypatch):
    await _tasks("send the deck to Mira", "book the venue", "draft the agenda")
    _use(monkeypatch, FakeLLM("Three are open.", calls=[("tasks", {})]), _jev({"choice": "table", "confidence": 0.91})[0])
    t = await _ask(client, text="what is open?")
    r = await client.post(f"/turns/{t['turn_id']}/thumb", headers=OWNER, json={"thumb": "down"})
    assert r.status_code == 200 and r.json()["thumb"] == "down"
    async with db.get_db() as c:
        row = await (await c.execute("SELECT text, type, jev, thumb FROM chat_turns")).fetchone()
    assert (row["text"], row["type"], row["thumb"]) == ("what is open?", "table", "down")
    assert json.loads(row["jev"])["pick"] == "table" and json.loads(row["jev"])["confidence"] == 0.91
    assert (await client.post(f"/turns/{t['turn_id']}/thumb", headers=OWNER, json={"thumb": "meh"})).status_code == 400
    assert (await client.post("/turns/nope/thumb", headers=OWNER, json={"thumb": "up"})).status_code == 404


async def test_a_card_thread_has_the_card_and_answers_it_as_the_owner(client, monkeypatch):
    await gate.apply(Proposal(intent="structured:people.jonas", content="Jonas runs the print shop",
                              evidence=[Evidence(ref="m1", source="an agent")]),
                     conversation_id=bus.MAIN, author="kip", action_id="act-1")
    (card,) = await mcp_server.pending_cards()
    cid = card["card_id"]
    llm = FakeLLM("Saved: Jonas runs the print shop.", calls=[("decide", {"card_id": cid, "approved": True})])
    _use(monkeypatch, llm)
    eng = Engine()

    async def pump():
        for _ in range(60):
            await eng.pump_inbox()
            await asyncio.sleep(0.05)
    p = asyncio.create_task(pump())
    t = await _ask(client, text="yes, that is right", card_id=cid)
    p.cancel()
    assert t["thread"] == f"card:{cid}" and t["card_id"] == cid
    assert "Jonas runs the print shop" in llm.seen[0]["system"] and ask.CARD_RULES in llm.seen[0]["system"]
    assert t["steps"] == [{"tool": "decide", "title": "Answer a question for the user", "write": True,
                           "outcome": "applied", "ok": True, "text": "Answer a question for the user"}]
    assert await mcp_server.pending_cards() == []
    # the thread goes on after the card is answered, with the earlier turn in the model's history
    llm2 = FakeLLM("Nothing else waits.")
    _use(monkeypatch, llm2)
    t2 = await _ask(client, text="anything else?", card_id=cid)
    assert ask.CARD_GONE in llm2.seen[0]["system"]
    assert llm2.seen[0]["messages"] == [
        {"role": "user", "content": "yes, that is right"},
        {"role": "assistant", "content": "Saved: Jonas runs the print shop.\n[done earlier: Answer a question for the user]"},
        {"role": "user", "content": "anything else?"}]
    listed = (await client.get(f"/turns?thread=card:{cid}", headers=OWNER)).json()
    assert [x["turn_id"] for x in listed["turns"]] == [t["turn_id"], t2["turn_id"]]
    r = await client.post("/turns", headers=OWNER, json={"text": "hm", "card_id": "no-such-card"})
    assert r.status_code == 404


async def test_a_write_from_ask_is_the_owners(client, monkeypatch):
    _use(monkeypatch, FakeLLM("Added.", calls=[("add_task", {"text": "call the printer"})]))
    eng = Engine()

    async def pump():
        for _ in range(60):
            await eng.pump_inbox()
            await asyncio.sleep(0.05)
    p = asyncio.create_task(pump())
    t = await _ask(client, text="add: call the printer")
    p.cancel()
    assert t["steps"][0]["write"] and t["steps"][0]["ok"], t["steps"]
    async with db.get_db() as c:
        row = await (await c.execute("SELECT channel, principal, meta FROM inbox")).fetchone()
    assert (row["channel"], row["principal"]) == ("mcp:user", principals.OWNER_ID)
    meta = json.loads(row["meta"])
    assert (meta["provenance"], meta["source"]) == ("user", "Ken chat")
    assert [x.text for x in await store.open_tasks()] == ["call the printer"]


async def test_only_the_owner_runs_a_turn(client, monkeypatch):
    llm = FakeLLM("never")
    _use(monkeypatch, llm)
    strong, _ = await principals.add("strong", list(principals.RIGHTS))       # every right is still not the owner
    for headers in (AGENT, {"authorization": f"Bearer {strong}"}):
        r = await client.post("/turns", headers=headers, json={"text": "what is open?"})
        assert r.status_code == 403, r.text
    assert (await client.post("/turns", json={"text": "what is open?"})).status_code == 401
    assert llm.seen == []
    async with db.get_db() as c:
        assert (await (await c.execute("SELECT COUNT(*) FROM chat_turns")).fetchone())[0] == 0


async def test_thread_reads_are_the_owners_and_one_thread_only(client, monkeypatch):
    _use(monkeypatch, FakeLLM("Noted."))
    a = await _ask(client, text="about the venue", thread="venue")
    b = await _ask(client, text="about the deck")
    listed = (await client.get("/turns?thread=venue", headers=OWNER)).json()
    assert [x["text"] for x in listed["turns"]] == ["about the venue"]
    assert [x["text"] for x in (await client.get("/turns", headers=OWNER)).json()["turns"]] == ["about the deck"]
    reader, _ = await principals.add("reader", ["read"])
    for headers in (AGENT, {"authorization": f"Bearer {reader}"}):
        for path in ("/turns?thread=venue", f"/turns/{a['turn_id']}", f"/turns/{b['turn_id']}"):
            r = await client.get(path, headers=headers)
            assert r.status_code == 403 and "about the" not in r.text, path
        for path in (f"/turns/{a['turn_id']}/stop", f"/turns/{a['turn_id']}/thumb"):
            assert (await client.post(path, headers=headers, json={"thumb": "up"})).status_code == 403
    assert (await client.post("/turns", headers=OWNER, json={"text": "x", "thread": "card:k1"})).status_code == 400


async def test_stop_cancels_a_working_turn_and_keeps_its_steps(client, monkeypatch):
    hold = asyncio.Event()
    _use(monkeypatch, FakeLLM("never said", calls=[("tasks", {})], hold=hold))
    r = await client.post("/turns", headers=OWNER, json={"text": "plan my week"})
    turn_id = r.json()["turn_id"]
    for _ in range(100):                                   # the working state shows the steps so far
        t = (await client.get(f"/turns/{turn_id}", headers=OWNER)).json()
        if t["steps"]:
            break
        await asyncio.sleep(0.02)
    assert t["status"] == "working" and t["steps"][0]["tool"] == "tasks"
    busy = await client.post("/turns", headers=OWNER, json={"text": "and next week?"})
    assert busy.status_code == 409                          # one turn at a time in a thread
    r = await client.post(f"/turns/{turn_id}/stop", headers=OWNER, json={})
    t = r.json()
    assert (t["status"], t["lead"], t["type"]) == ("stopped", ask.STOPPED, "text")
    assert t["steps"][0]["tool"] == "tasks" and not hold.is_set()
    assert (await client.post(f"/turns/{turn_id}/stop", headers=OWNER, json={})).json()["status"] == "stopped"
    _use(monkeypatch, FakeLLM("Ok."))
    assert (await _ask(client, text="and next week?"))["status"] == "done"   # the thread is free again
    async with db.get_db() as c:                            # a turn its process left behind (a restart)
        await c.execute("INSERT INTO chat_turns (id, thread, text, status, at) VALUES ('t-old', 'chat', 'x', 'working', 1)")
        await c.commit()
    assert (await client.get("/turns/t-old", headers=OWNER)).json()["status"] == "stopped"


async def test_a_secret_never_reaches_the_model_or_the_store(client, monkeypatch):
    llm = FakeLLM("never")
    _use(monkeypatch, llm)
    r = await client.post("/turns", headers=OWNER, json={"text": "my key is sk-" + "Ab3" * 12})
    assert r.status_code == 400 and r.json()["outcome"] == "secret_blocked" and "Ab3" not in r.text
    assert llm.seen == []
