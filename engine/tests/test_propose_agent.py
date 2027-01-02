"""An agent proposes a new agent (propose_agent): it may give only the rights it holds; the owner answers one card;
a yes makes the principal with no token and its first commitments; the agent that proposed it takes the token once
(claim_agent). The token is never stored or shown anywhere else. The data is invented."""
import asyncio
import contextlib
import json
import logging
import sqlite3

import httpx

from ken import ask, db, mcp_server, principals
from ken.consent import gate
from ken.contracts import Action, ActionKind, Evidence, Proposal
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms

from . import pause, running
from .test_ask import FakeLLM, _done

WRITER = principals.Principal("writer", frozenset({"read", "propose"}))
SCOUT = principals.Principal("scout", frozenset({"read:tasks", "propose:tasks"}))
WHY = "Finds launch threads for the morning posts"
FIRST = ["Find three launch threads on agents", "Draft one reply for each"]


async def _fresh(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    for p in (WRITER, SCOUT):
        await principals.add(p.id, sorted(p.rights))


async def _propose(who: str, name: str, rights: list, **more) -> dict:
    """propose_agent through the engine, as `who` (owner = the owner's own token)."""
    return await _act(who, "propose_agent", {"name": name, "rights": rights, "why": WHY, **more})


async def _act(who: str, tool: str, args: dict) -> dict:
    """One typed write through the engine, as `who`: the engine's answer to it."""
    a = Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL,
               channel="mcp:user" if who == "owner" else f"mcp:agent:{who}", principal=who, at=now_ms(),
               text=json.dumps({"tool": tool, "args": args}))
    await bus.append_action(a)
    await Engine().pump_inbox()
    return next(r.body for _, r in await bus.read_outbox(bus.MAIN, 0) if r.body.get("reply_to") == a.id)


async def _mcp(p, tool: str, **args) -> dict:
    """One MCP tool call in this process, as principal `p`."""
    srv = mcp_server.build_server()
    tok, ptok = mcp_server._CALLER.set(p.channel), mcp_server._PRINCIPAL.set(p)
    try:
        res = await srv.call_tool(tool, args)
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)
    return json.loads(res.content[0].text)


async def _approved(name: str = "researcher", rights=("read:tasks",)) -> str:
    body = await _propose("writer", name, list(rights), platform="Claude Code", commitments=FIRST)
    assert body["outcome"] == "pending" and len(body["cards"]) == 1, body
    assert await gate.resolve(body["cards"][0], approved=True, owner_client=True) == "applied"
    return body["cards"][0]


async def test_wider_rights_are_refused_at_once_with_no_card(tmp_path):
    await _fresh(tmp_path)
    out = await _mcp(SCOUT, "propose_agent", name="helper", rights=["read", "propose:tasks"], why=WHY)
    assert out["outcome"] == "forbidden" and "do not hold: read;" in out["text"], out
    out = await _mcp(WRITER, "propose_agent", name="helper", rights=["read:people", "decide", "as-owner"], why=WHY)
    assert out["outcome"] == "forbidden" and "as-owner, decide" in out["text"], out
    # the engine checks it too: it is the one authority, whatever the front door did
    body = await _propose("scout", "helper", ["propose:people"])
    assert body["outcome"] == "forbidden" and not body["cards"]
    body = await _propose("writer", "helper", ["decide"])
    assert body["outcome"] == "forbidden" and not body["cards"]
    assert await mcp_server.pending_cards() == []
    # a right the caller holds is fine, a narrower one too; the owner may give any right
    assert (await _propose("scout", "helper", ["read:tasks"]))["outcome"] == "pending"
    assert (await _propose("owner", "auditor", ["decide", "as-owner"]))["outcome"] == "pending"
    # a bad input is refused with the reason, and no card
    for args, why in (({"name": "Big Bot", "rights": ["read"]}, "a name is"), ({"name": "x", "rights": []}, "at least one"),
                      ({"name": "x", "rights": ["fly"]}, "unknown right(s): fly"),
                      ({"name": "x", "rights": ["read"], "commitments": ["a"] * 6}, "up to 5"),
                      ({"name": "x", "rights": ["read"], "platform": "p" * 41}, "platform"),
                      ({"name": "x", "rights": ["read"], "why": ""}, "why")):
        body = await _propose("writer", **args)
        assert body["outcome"] == "invalid" and why in body["text"] and not body["cards"], (args, body)
    assert len(await mcp_server.pending_cards()) == 2


async def test_the_card_shows_the_agent_and_a_yes_makes_it_with_no_token(tmp_path):
    await _fresh(tmp_path)
    body = await _propose("writer", "researcher", ["read:tasks"], platform="Claude Code", commitments=FIRST)
    (card,) = await mcp_server.pending_cards()
    assert body["cards"] == [card["card_id"]] and card["type"] == "agent" and card["who"] == "writer"
    assert (card["title"], card["subject"], card["question"]) == ("New agent", "researcher", "Add the agent researcher?")
    assert card["agent"] == {"name": "researcher", "rights": ["read:tasks"], "platform": "Claude Code", "why": WHY,
                             "commitments": FIRST, "proposed_by": "writer"}
    assert card["note"] == WHY and card["show"]["yes"] == "Add it" and "writer is told" in card["show"]["effect"][1]
    assert "rights: read:tasks · platform: Claude Code" in mcp_server.render_card(card)
    # the agent that asked sees its own card; another agent does not
    assert [c["card_id"] for c in (await _mcp(SCOUT, "cards"))["cards"]] == []
    assert [c["card_id"] for c in (await _mcp(WRITER, "cards"))["cards"]] == [card["card_id"]]
    # Yes and No only: an edit is ignored, and no trust setting applies it without the card
    assert await gate.resolve(card["card_id"], approved=True, edited="read, propose, decide", owner_client=True) == "applied"
    (p,) = [x for x in await principals.listing() if x["id"] == "researcher"]
    assert (p["rights"], p["platform"], p["proposed_by"], p["tokens"]) == (["read:tasks"], "Claude Code", "writer", [])
    rows = json.loads(await mcp_server.tasks(owner="principal:researcher"))["tasks"]
    assert sorted(t["text"] for t in rows) == sorted(FIRST) and {t["owner_type"] for t in rows} == {"agent"}
    made = await store.changes_between(0, now_ms(), card=card["card_id"])
    assert len(made) == 2 and {(r["principal"], r["provenance"]) for r in made} == {("writer", "user_instructed")}
    assert (await mcp_server.pending_cards()) == []
    # a No makes nothing
    no = await _propose("writer", "reviewer", ["read:tasks"], commitments=["Read the drafts"])
    assert await gate.resolve(no["cards"][0], approved=False, owner_client=True) == "rejected"
    assert await principals.resolve("reviewer") is None
    assert json.loads(await mcp_server.tasks(owner="principal:reviewer"))["tasks"] == []


async def test_the_proposer_claims_a_working_token_once(tmp_path):
    await _fresh(tmp_path)
    card = await _approved()
    got = await _mcp(WRITER, "claim_agent", card_id=card)
    assert got["outcome"] == "claimed" and got["name"] == "researcher" and got["token"]
    token = got["token"]
    assert (await principals.by_token(token)).rights == frozenset({"read:tasks"})
    assert (await _mcp(WRITER, "claim_agent", card_id=card))["outcome"] == "refused"      # once
    # an MCP call with the token is authorized with exactly those rights
    head = {"authorization": f"Bearer {token}", "accept": "application/json, text/event-stream"}
    app = mcp_server.http_app(None)
    async with running(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as c:
        async def tool(name, **args):
            call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
            r = await c.post("/mcp", json=call, headers=head)
            assert r.status_code == 200, r.text
            return json.loads(r.json()["result"]["content"][0]["text"])
        mine = await tool("tasks", mine=True)
        assert sorted(t["text"] for t in mine["tasks"]) == sorted(FIRST)
        assert (await tool("events"))["outcome"] == "forbidden"
        assert (await tool("add_task", text="something new"))["outcome"] == "forbidden"
        assert (await tool("claim_agent", card_id=card))["outcome"] == "forbidden"         # no propose right
    (p,) = [x for x in await principals.listing() if x["id"] == "researcher"]
    assert len(p["tokens"]) == 1 and p["tokens"][0]["last_used_at"]


async def test_a_claim_is_refused_to_others_before_the_answer_after_no_and_after_7_days(tmp_path):
    await _fresh(tmp_path)
    nothing = {"outcome": "refused", "text": "nothing to claim for this card id"}
    open_card = (await _propose("writer", "researcher", ["read:tasks"]))["cards"][0]
    assert await _mcp(WRITER, "claim_agent", card_id=open_card) == nothing                # before the answer
    assert await gate.resolve(open_card, approved=True, owner_client=True) == "applied"
    assert await _mcp(SCOUT, "claim_agent", card_id=open_card) == nothing                 # another principal
    assert await _mcp(principals.OWNER, "claim_agent", card_id=open_card) == {"outcome": "refused",
                                                                              "text": mcp_server.OWNER_CLAIM}
    assert await _mcp(WRITER, "claim_agent", card_id="0" * 32) == nothing                 # no such card
    no = (await _propose("writer", "reviewer", ["read:tasks"]))["cards"][0]
    assert await gate.resolve(no, approved=False, owner_client=True) == "rejected"
    assert await _mcp(WRITER, "claim_agent", card_id=no) == nothing                       # after No
    async with db.get_db() as c:                                                          # the yes was 8 days ago
        await c.execute("UPDATE principals SET created_at=? WHERE id='researcher'", (now_ms() - 8 * 86_400_000,))
        await c.commit()
    assert await _mcp(WRITER, "claim_agent", card_id=open_card) == nothing
    late = await _approved("helper")
    await principals.revoke("helper")
    assert await _mcp(WRITER, "claim_agent", card_id=late) == nothing                     # revoked before the claim
    assert [p["tokens"] for p in await principals.listing() if p["id"] in ("researcher", "helper")] == [[], []]


async def test_at_most_3_open_agent_cards_per_caller(tmp_path):
    await _fresh(tmp_path)
    cards = [(await _propose("writer", f"helper-{i}", ["read"]))["cards"][0] for i in range(3)]
    fourth = await _propose("writer", "helper-4", ["read"])
    assert fourth["outcome"] == "invalid" and "3 agent cards of yours" in fourth["text"] and not fourth["cards"]
    assert (await _propose("scout", "scout-helper", ["read:tasks"]))["outcome"] == "pending"   # another caller's own 3
    assert await gate.resolve(cards[0], approved=False, owner_client=True) == "rejected"
    assert (await _propose("writer", "helper-4", ["read"]))["outcome"] == "pending"


async def test_a_live_name_is_refused_and_a_name_that_goes_live_fails_the_yes(tmp_path):
    await _fresh(tmp_path)
    for name in ("writer", "owner"):
        body = await _propose("writer", name, ["read"])
        assert body["outcome"] == "invalid" and "is in use" in body["text"] and not body["cards"], body
    card = (await _propose("writer", "helper", ["read"], commitments=["Read the inbox"]))["cards"][0]
    again = await _propose("scout", "helper", ["read:tasks"])
    assert again["outcome"] == "invalid" and "already waits" in again["text"]
    await principals.add("helper", ["read:people"], "n8n")                   # the owner plugs it in by hand meanwhile
    assert await gate.resolve(card, approved=True, owner_client=True) == "failed"
    (p,) = [x for x in await principals.listing() if x["id"] == "helper"]
    assert (p["rights"], p["platform"], p["proposed_by"], len(p["tokens"])) == (["read:people"], "n8n", None, 1)
    assert json.loads(await mcp_server.tasks(owner="principal:helper"))["tasks"] == []
    assert await mcp_server.pending_cards() == []
    (answer,) = json.loads(await mcp_server.events(answers=True))["answers"]
    assert (answer["card_id"], answer["answer"]) == (card, "failed")
    assert (await _mcp(WRITER, "claim_agent", card_id=card))["outcome"] == "refused"


async def test_a_paused_or_revoked_proposer_is_refused(tmp_path):
    await _fresh(tmp_path)
    await pause("scout")
    body = await _propose("scout", "helper", ["read:tasks"])
    assert body["outcome"] == "forbidden" and "paused" in body["text"] and not body["cards"]
    await principals.revoke("writer")
    assert await principals.resolve("writer") is None
    assert (await _propose("writer", "helper", ["read"]))["outcome"] == "forbidden"
    assert await mcp_server.pending_cards() == []


async def test_the_token_is_in_no_row_event_change_card_or_read(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    await _fresh(tmp_path)
    card = await _approved()
    token = (await _mcp(WRITER, "claim_agent", card_id=card))["token"]
    assert len(token) >= 40
    # every row of every table: Ken keeps the sha256 only
    async with db.get_db() as c:
        tables = [r[0] for r in await (await c.execute("SELECT name FROM sqlite_master WHERE type='table'")).fetchall()]
        for t in tables:
            for row in await (await c.execute(f"SELECT * FROM {t}")).fetchall():
                assert token not in json.dumps(list(row), default=str), t
    # every read, as the owner and as the agent that claimed it
    for p in (principals.OWNER, WRITER):
        for tool, args in (("pending", {}), ("cards", {"status": "all"}), ("card", {"card_id": card}),
                           ("changes", {"since": "2000-01-01"}), ("events", {"answers": True}), ("world", {}),
                           ("tasks", {"status": "all"}), ("find", {"query": "launch"}), ("who_is", {"name": "researcher"})):
            assert token not in json.dumps(await _mcp(p, tool, **args)), (p.id, tool)
    assert all(token not in r.getMessage() for r in caplog.records)


async def test_a_claim_race_has_one_winner(tmp_path):
    await _fresh(tmp_path)
    card = await _approved()
    got = await asyncio.gather(*(principals.claim(card, "writer") for _ in range(4)))
    assert sum(g is not None for g in got) == 1
    assert [len(p["tokens"]) for p in await principals.listing() if p["id"] == "researcher"] == [1]


@contextlib.asynccontextmanager
async def _pumping():
    """The engine's loop in the background, so a decide() over MCP gets its answer."""
    eng, stop = Engine(), asyncio.Event()

    async def pump():
        while not stop.is_set():
            await eng.pump_inbox()
            await asyncio.sleep(0.02)
    task = asyncio.create_task(pump())
    try:
        yield
    finally:
        stop.set()
        await task


async def test_an_agent_card_is_answered_only_by_the_owners_own_client(tmp_path, monkeypatch, capsys):
    await _fresh(tmp_path)
    one, two, three = [(await _propose("writer", n, ["read:tasks"]))["cards"][0] for n in ("researcher", "reviewer", "editor")]
    await gate.apply(Proposal(intent="structured:people.jack", content="Jack is my manager",
                              evidence=[Evidence(ref="m1", source="user")]), conversation_id=bus.MAIN, author="ken")
    (plain,) = [c["card_id"] for c in await mcp_server.pending_cards() if c["type"] != "agent"]
    owner = {"authorization": "Bearer owner-secret"}
    app = mcp_server.http_app("owner-secret")
    async with running(app), _pumping(), httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                                            base_url="http://127.0.0.1") as c:
        async def tool(headers, name, **args):
            call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
            r = await c.post("/mcp", json=call, headers={"accept": "application/json, text/event-stream", **headers})
            assert r.status_code == 200, r.text
            return json.loads(r.json()["result"]["content"][0]["text"])
        # Ask runs with the owner's token, but its model is not the owner's tap
        llm = FakeLLM("Done.", calls=[("answer", {"card_id": one, "approved": True})])
        monkeypatch.setattr(ask, "_llm", lambda: llm)
        r = await c.post("/turns", headers=owner, json={"text": "add the researcher"})
        await _done(c, r.json()["turn_id"])
        assert json.loads(llm.outs[0])["outcome"] == "app_only"
        # an ordinary card is answered from any client that holds `decide`, as before
        assert (await tool(owner, "decide", card_id=plain, approved=True))["outcome"] == "applied"
        # the owner's token (the terminal app on the Ken machine): Yes and No
        assert (await tool(owner, "decide", card_id=two, approved=True))["outcome"] == "applied"
        assert (await tool(owner, "answer", card_id=three, approved=False))["outcome"] == "rejected"
    # stdio, a tokenless engine and the gate itself by default: refused, Yes or No; the card stays open
    async with _pumping():
        for approved in (True, False):
            out = json.loads(await mcp_server.decide(one, approved, timeout=5))
            assert (out["outcome"], out["text"]) == ("app_only", mcp_server.APP_ONLY), out
    assert await gate.resolve(one, approved=True) == "app_only"
    (shown,) = await mcp_server.pending_cards()
    assert shown["card_id"] == one and shown["answer"].startswith(mcp_server.APP_ONLY)
    assert mcp_server.APP_ONLY in mcp_server.render_card(shown)
    tokenless = mcp_server.http_app(None)
    await principals.revoke("writer", "")
    await principals.revoke("scout", "")
    async with running(tokenless), _pumping(), httpx.AsyncClient(transport=httpx.ASGITransport(app=tokenless),
                                                                  base_url="http://127.0.0.1") as c:
        call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "decide", "arguments": {"card_id": one, "approved": True}}}
        r = await c.post("/mcp", json=call, headers={"accept": "application/json, text/event-stream"})
        assert json.loads(r.json()["result"]["content"][0]["text"])["outcome"] == "app_only"
    # `ken decide` on the Ken machine: the owner's own client
    monkeypatch.setattr(db, "engine_is_running", lambda: True)
    async with _pumping():
        await asyncio.to_thread(__import__("ken.__main__", fromlist=["_cmd_decide"])._cmd_decide, one, "yes", "")
    assert capsys.readouterr().out.startswith("applied")
    assert await mcp_server.pending_cards() == []
    assert {p["id"] for p in await principals.listing()} >= {"researcher", "reviewer"}
    assert await principals.resolve("editor") is None


async def test_a_failed_mint_leaves_the_claim_open(tmp_path, monkeypatch):
    await _fresh(tmp_path)
    card = await _approved()

    def broken(_):
        raise sqlite3.OperationalError("disk I/O error")
    real = principals._hash
    monkeypatch.setattr(principals, "_hash", broken)                  # the token cannot be stored
    try:
        await principals.claim(card, "writer")
        raise AssertionError("the claim went on with no token")
    except sqlite3.OperationalError:
        pass
    monkeypatch.setattr(principals, "_hash", real)
    async with db.get_db() as c:
        row = await (await c.execute("SELECT claimed_at FROM principals WHERE id='researcher'")).fetchone()
        assert row["claimed_at"] is None and not await (await c.execute("SELECT 1 FROM tokens WHERE principal='researcher'")).fetchall()
    got = await _mcp(WRITER, "claim_agent", card_id=card)                # the claim is still open
    assert got["outcome"] == "claimed" and (await principals.by_token(got["token"])).id == "researcher"


async def test_an_agent_the_owner_proposed_gets_its_token_from_ken_token_add(tmp_path, capsys):
    await _fresh(tmp_path)
    body = await _propose("owner", "auditor", ["read:tasks"])
    assert "ken token add auditor" in body["text"] and "claim_agent" not in body["text"]
    assert await gate.resolve(body["cards"][0], approved=True, owner_client=True) == "applied"
    # every owner client is the one principal `owner` (an OAuth app too): none takes the token by MCP
    assert await _mcp(principals.OWNER, "claim_agent", card_id=body["cards"][0]) == {
        "outcome": "refused", "text": mcp_server.OWNER_CLAIM}
    assert await principals.claim(body["cards"][0], principals.OWNER_ID) is None
    (p,) = [x for x in await principals.listing() if x["id"] == "auditor"]
    assert (p["proposed_by"], p["tokens"]) == ("owner", [])
    from ken.__main__ import _cmd_token
    assert await asyncio.to_thread(_cmd_token, "add", "auditor", "", "") == 0      # no rights: it keeps its own
    token = capsys.readouterr().out.strip().splitlines()[-1]
    assert (await principals.by_token(token)).rights == frozenset({"read:tasks"})


async def test_first_commitments_are_kept_as_an_approved_task_card_keeps_a_task(tmp_path):
    await _fresh(tmp_path)
    card = await _approved()
    agent_rows = await store.changes_between(0, now_ms(), card=card)
    plain = await _act("writer", "add_task", {"text": "Send the draft to Mira"})
    assert plain["outcome"] == "pending", plain                         # the same raiser, an ordinary task card
    assert await gate.resolve(plain["cards"][0], approved=True) == "applied"
    task_rows = await store.changes_between(0, now_ms(), card=plain["cards"][0])
    # the write belongs to the principal that raised it, through the card; the card is the consent and the evidence
    assert {(r["principal"], r["provenance"]) for r in agent_rows} == {(r["principal"], r["provenance"]) for r in task_rows}
    assert {(r["principal"], r["provenance"]) for r in agent_rows} == {("writer", "user_instructed")}
    stored = {t.text: t for t in await store.open_tasks()}
    assert {stored[t].provenance.value for t in FIRST} == {stored["Send the draft to Mira"].provenance.value}


async def test_only_the_raiser_and_a_caller_that_decides_see_an_agent_card(tmp_path):
    await _fresh(tmp_path)
    reader = principals.Principal("reader", frozenset({"read", "propose"}))
    await principals.add("reader", ["read", "propose"])
    card = (await _propose("writer", "researcher", ["read:tasks"]))["cards"][0]

    async def seen(p) -> bool:
        one = await _mcp(p, "card", card_id=card)
        listed = [c["card_id"] for c in (await _mcp(p, "cards", status="all"))["cards"]]
        assert ("status" in one) == (card in listed), (p.id, one, listed)
        return card in listed
    for answer in (None, True):
        if answer:
            assert await gate.resolve(card, approved=True, owner_client=True) == "applied"
        else:
            assert [c["card_id"] for c in await _mcp(reader, "pending")] == []
        assert [await seen(p) for p in (WRITER, principals.OWNER, reader, SCOUT)] == [True, True, False, False]
    assert json.loads(await mcp_server.events(answers=True))["answers"]               # the owner reads the answer
    assert (await _mcp(reader, "events", answers=True))["answers"] == []


async def test_the_owner_client_mark_is_per_http_call_in_any_order_and_at_once(tmp_path):
    await _fresh(tmp_path)
    one, two, three = [(await _propose("writer", n, ["read:tasks"]))["cards"][0] for n in ("researcher", "reviewer", "editor")]
    four = (await _propose("owner", "auditor", ["read:tasks"]))["cards"][0]
    deputy, _ = await principals.add("deputy", ["read", "decide"])          # may decide, but is not the owner
    owner, other = {"authorization": "Bearer owner-secret"}, {"authorization": f"Bearer {deputy}"}
    app = mcp_server.http_app("owner-secret")
    async with running(app), _pumping(), httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                                            base_url="http://127.0.0.1") as c:
        async def decide(headers, card_id):
            call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                    "params": {"name": "decide", "arguments": {"card_id": card_id, "approved": True}}}
            r = await c.post("/mcp", json=call, headers={"accept": "application/json, text/event-stream", **headers})
            assert r.status_code == 200 and "mcp-session-id" not in r.headers, r.text    # stateless: no session
            return json.loads(r.json()["result"]["content"][0]["text"])["outcome"]
        assert await decide(owner, one) == "applied"                      # the owner first, then another: refused
        assert await decide(other, two) == "app_only"
        assert await decide(owner, two) == "applied"                      # and the other way round
        assert await asyncio.gather(decide(other, three), decide(owner, four)) == ["app_only", "applied"]
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == [three]
