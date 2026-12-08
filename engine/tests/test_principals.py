"""Principals and the one authority check: every tool and every plain-HTTP route needs one right,
`allowed()` denies by default, old config tokens keep their rights, and a card answer records who
decided."""
import json

import httpx
import pytest

from ken import db, mcp_server, principals
from ken.consent import gate
from ken.consent.judge import Decision, Verdict
from ken.contracts import Action, ActionKind, Proposal, Provenance
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms


async def _setup(tmp_path, config: str = ""):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    if config:
        (tmp_path / "config.yaml").write_text(config)


def _value(spec: dict):
    return {"string": "x", "boolean": True, "integer": 1, "number": 1, "array": [], "object": {}}.get(spec.get("type"), "x")


async def _call(srv, tool, args, rights):
    p = principals.Principal("t", frozenset(rights))
    tok, ptok = mcp_server._CALLER.set(p.channel), mcp_server._PRINCIPAL.set(p)
    try:
        return json.dumps(await srv.call_tool(tool, args), default=str)
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)


# every right a principal can hold: the five base rights, and read/propose for each kind
ALL_RIGHTS = set(principals.RIGHTS) | {f"{v}:{k}" for v in ("read", "propose") for k in principals.KINDS}


def _grants(held: str, need: str) -> bool:
    return principals.allowed(principals.Principal("x", frozenset({held})), need)


def _just(need: str) -> set:
    """The smallest rights that grant `need`: one kind for `…:any`, else the right itself."""
    return {need.split(":")[0] + ":people"} if need.endswith(":any") else {need}


@pytest.fixture
def no_engine(monkeypatch):
    async def answered(kind, text, **kw):                 # a write is answered at once: no engine to wait for
        return {"text": "ok", "outcome": "ok", "cards": [], "result": []}
    monkeypatch.setattr(mcp_server, "_post", answered)


async def test_every_tool_and_route_names_one_known_right(tmp_path, monkeypatch):
    await _setup(tmp_path)
    assert set(mcp_server.REQUIRES) == set(mcp_server.TOOL_NAMES)
    built, real = [], mcp_server.build_server
    monkeypatch.setattr(mcp_server, "build_server", lambda: built.append(real()) or built[-1])
    mcp_server.http_app("owner-secret")
    routes = {f"{m} {r.path}" for r in built[0]._custom_starlette_routes for m in r.methods - {"HEAD"}}
    # every plain-HTTP route needs one right, is the owner's alone, or is the web UI's (no data): a new
    # route in none fails here
    assert routes == set(mcp_server.ROUTE_REQUIRES) | mcp_server.OWNER_ROUTES | mcp_server.PUBLIC_ROUTES
    assert not set(mcp_server.ROUTE_REQUIRES) & mcp_server.OWNER_ROUTES
    assert not (set(mcp_server.ROUTE_REQUIRES) | mcp_server.OWNER_ROUTES) & mcp_server.PUBLIC_ROUTES
    for right in set(mcp_server.REQUIRES.values()) | set(mcp_server.ROUTE_REQUIRES.values()):
        assert principals.valid_right(right) or right in ("read:any", "propose:any"), right


async def test_each_tool_refuses_a_caller_without_its_right_and_serves_one_with_it(tmp_path, no_engine):
    await _setup(tmp_path)
    srv = mcp_server.build_server()
    tools = {t.name: t for t in await srv.list_tools()}
    assert set(tools) == set(mcp_server.REQUIRES)
    for name, right in mcp_server.REQUIRES.items():
        schema = tools[name].input_schema or {}
        args = {k: _value(schema["properties"][k]) for k in schema.get("required", [])}
        others = {r for r in ALL_RIGHTS if not _grants(r, right)}      # every right that does not grant it
        refused = await _call(srv, name, args, others)
        assert mcp_server.FORBIDDEN.format(right).replace("`", "") in refused.replace("`", "").replace("\\", ""), (name, refused)
        served = await _call(srv, name, args, _just(right))
        assert "forbidden" not in served, (name, served)


async def test_each_route_refuses_a_caller_without_its_right(tmp_path, no_engine):
    await _setup(tmp_path)
    tokens = {}
    for right in ALL_RIGHTS:
        tokens[right], _ = await principals.add(right.replace(":", "-"), [right])
    app = mcp_server.http_app(None)                        # no config token: the stored tokens turn the gate on
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        for route, right in mcp_server.ROUTE_REQUIRES.items():
            method, path = route.split(" ")
            for held, token in tokens.items():
                r = await c.request(method, path, headers={"authorization": f"Bearer {token}"}, content=b"hello")
                assert (r.status_code == 403) == (not _grants(held, right)), (route, held, r.status_code, r.text)
        assert (await c.get("/today")).status_code == 401                         # no token at all
        assert (await c.get("/today", headers={"authorization": "Bearer nope"})).status_code == 401


async def test_old_config_tokens_keep_their_rights_and_are_never_stored(tmp_path, no_engine):
    await _setup(tmp_path, "http:\n  agent_tokens: {commitments: agent-secret}\n")
    app = mcp_server.http_app("owner-secret", agent_tokens={"commitments": "agent-secret"})
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        assert (await c.get("/today", headers={"authorization": "Bearer owner-secret"})).status_code == 200
        assert (await c.get("/t/owner-secret/today")).status_code == 200            # the path token: the owner
        assert (await c.get("/today", headers={"authorization": "Bearer agent-secret"})).status_code == 200
        assert (await c.post("/", headers={"authorization": "Bearer agent-secret"}, content=b"hi")).status_code == 200
    assert (await principals.resolve("commitments")).rights == principals.AGENT_RIGHTS
    assert await principals.resolve("someone") is None                              # unknown: no rights
    async with db.get_db() as conn:
        assert (await (await conn.execute("SELECT count(*) FROM tokens")).fetchone())[0] == 0
    with pytest.raises(ValueError):
        await principals.add("commitments", ["read"])                               # a config agent's name is taken


async def test_a_revoked_token_stops_and_the_rights_follow_the_principal(tmp_path):
    await _setup(tmp_path)
    token, tid = await principals.add("phone", ["read", "propose", "decide", "as-owner"])
    second, _ = await principals.add("phone", None)                                   # a second token: rotation
    assert (await principals.by_token(token)).id == "phone"
    assert await principals.revoke("phone", tid)
    assert await principals.by_token(token) is None and (await principals.by_token(second)).id == "phone"
    assert await principals.revoke("phone")
    assert await principals.by_token(second) is None and await principals.resolve("phone") is None
    assert principals.id_of_channel("mcp:user") == principals.id_of_channel("cli:local") == "owner"
    assert principals.id_of_channel("tui") is None and principals.allowed(None, "read") is False


async def _card(tmp_path, decider_channel: str, decider: str = ""):
    p = Proposal(intent="structured:people.jack", content="Jack is my manager", provenance=Provenance.WORLD)
    assert await gate.apply(p, conversation_id=bus.MAIN, author="ken") == "pending"
    async with db.get_db() as c:
        ask_id = (await (await c.execute("SELECT ask_id FROM pending")).fetchone())["ask_id"]
    await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.ACTION_RESPONSE,
                                   channel=decider_channel, token=f"approve:{ask_id}", at=now_ms(),
                                   principal=decider))
    await Engine().pump_inbox()
    async with db.get_db() as c:
        rows = await (await c.execute("SELECT reason FROM audit WHERE kind='card_outcome'")).fetchall()
    return ask_id, [json.loads(r["reason"]) for r in rows]


async def test_only_a_principal_with_decide_answers_and_the_answer_records_who(tmp_path):
    await _setup(tmp_path)
    await principals.add("panel", ["read", "propose", "decide"])
    await principals.add("coder", ["read", "propose"])
    _, rows = await _card(tmp_path, "mcp:agent:coder", "coder")
    assert rows == [] and await store.get_structured("people.") == []                # refused: no decide
    _, rows = await _card(tmp_path, "mcp:agent:panel", "panel")
    assert [r["decided_by"] for r in rows] == ["panel"]
    assert [e.kind for e in await store.get_structured("people.")] == ["people.jack"]


async def test_as_owner_sets_the_ceiling_not_the_channel(tmp_path):
    from ken.engine import _provenance_of
    await _setup(tmp_path)
    await principals.add("phone", ["read", "propose", "as-owner"])
    await principals.add("coder", ["read", "propose"])
    asks = type("A", (), {"channel": "mcp:agent:x", "meta": {"provenance": "user"}})()
    assert _provenance_of(asks, await principals.resolve("phone")) is Provenance.USER_INSTRUCTED
    assert _provenance_of(asks, await principals.resolve("coder")) is Provenance.WORLD


async def test_a_principal_can_own_a_task(tmp_path):
    from ken.agents.base import Context
    from ken.capabilities import Proposer
    from ken.captures import Captures
    from ken.util import owner_label
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    ctx = Context(conversation_id=bus.MAIN, now=now_ms())
    ctx.propose = Proposer(conversation_id=bus.MAIN, author="ken")
    cap = Captures(ctx, provenance=Provenance.USER_INSTRUCTED)
    await cap.add_task("ship the release notes", owner="principal:coder")
    await cap.add_task("ship the changelog", owner="principal:nobody")
    owners = {t.text: t.owner for t in await store.open_tasks()}
    assert owners == {"ship the release notes": "principal:coder", "ship the changelog": "nobody"}
    assert owner_label("principal:coder") == "coder"


class _Keeps:
    """A judge that keeps every write and records what it saw."""
    def __init__(self):
        self.seen = []

    async def __call__(self, proposal, *, message, existing):
        self.seen.append(proposal)
        return Decision(Verdict.KEEP)


async def test_trust_an_agent_asks_first_unless_it_writes_as_the_owner(tmp_path):
    """What the Trust section of an agent's page says. Its own token (no `as-owner`): asks first. Each write is a
    card and nothing lands on its own, whatever provenance it asks for; only a work slot is set at once. With
    `as-owner` (Auto) it writes as the owner: Ken's judge decides, as for the owner's own apps."""
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    eng, judge = Engine(), _Keeps()
    eng.judge = judge

    async def send(tool: str, **args) -> dict:
        a = Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL, channel="mcp:agent:coder",
                   principal="coder", text=json.dumps({"tool": tool, "args": args}),
                   meta={"provenance": "user", "source": "coder"}, at=now_ms())
        await bus.append_action(a)
        await eng.pump_inbox()
        return next(r.body for _, r in await bus.read_outbox(bus.MAIN, 0) if r.body.get("reply_to") == a.id)

    tid, _ = await store.add_task("water the ferns", Provenance.USER_STATED)
    for tool, args in (("add_task", {"text": "review the pricing page"}), ("log_event", {"text": "shipped the beta"}),
                       ("remember", {"kind": "person", "name": "Ruth Vale", "note": "Ruth runs the Larder kitchen."}),
                       ("complete_task", {"task": tid})):
        out = await send(tool, **args)
        assert out["outcome"] == "pending" and len(out["cards"]) == 1, (tool, out)
    assert [t.text for t in await store.open_tasks()] == ["water the ferns"]          # nothing landed on its own
    assert await store.recent_events() == [] and await store.get_structured("people.") == []
    out = await send("schedule_task", task=tid, start="2099-01-05T10:00", minutes=30)
    assert out["outcome"] == "slotted"                                               # the one write it makes at once

    assert await principals.set_rights("coder", ["read", "propose", "as-owner"])      # Auto: it writes as the owner
    out = await send("add_task", text="draft the launch note")
    assert out["outcome"] == "task" and out["cards"] == []
    assert judge.seen[-1].content == "draft the launch note"                          # the judge decided
