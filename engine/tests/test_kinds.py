"""Kinds that agents define (kinds.py): define_kind is always a card, and the kind exists only on the
owner's yes; the gate checks every write to a defined kind against its definition, with no judge, and
says why it refuses one; plain rights cover the defined kinds, scoped ones never; the reads show the
fields. The data is invented."""
import asyncio
import json
from datetime import datetime, timedelta

import httpx
import pytest

from ken import db, mcp_server, principals
from ken.consent import gate
from ken.consent import judge as _judge
from ken.contracts import Action, ActionKind
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms

IDEA = {"title": {"type": "text", "required": True}, "angle": {"type": "text", "required": True},
        "source": {"type": "url"}, "status": {"type": "enum", "values": ["new", "used", "dropped"], "required": True},
        "post": {"type": "ref", "to": "x_post"}}
POST = {"url": {"type": "url", "required": True}, "posted": {"type": "date"}, "idea": {"type": "ref", "to": "idea"}}
GOOD = {"title": "Agents forget", "angle": "a brain for your agents", "status": "new"}
WRITER = principals.Principal("writer", frozenset({"read", "propose"}))
HR = principals.Principal("hr", frozenset({"read:people", "propose:people"}))


class _NoJudge:
    """A judge that fails the test if a write to a defined kind ever reaches it."""
    async def __call__(self, *a, **kw):
        raise AssertionError("the judge ran on a typed record")


async def _fresh(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    for pid, rights in (("writer", ["read", "propose"]), ("grok", ["propose"]), ("hr", ["read:people", "propose:people"])):
        await principals.add(pid, rights)


async def _write(tool, args, who="writer", provenance="", judge=None):
    """One typed write through the engine, as `who` (owner = the owner's own token), with a judge that must not run
    (or `judge`, for a built-in kind)."""
    a = Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL,
               channel="mcp:user" if who == "owner" else f"mcp:agent:{who}", principal=who, at=now_ms(),
               text=json.dumps({"tool": tool, "args": args}), meta={"provenance": provenance} if provenance else {})
    await bus.append_action(a)
    engine = Engine()
    engine.judge = judge or _NoJudge()
    await engine.pump_inbox()
    return next(r.body for _, r in await bus.read_outbox(bus.MAIN, 0) if r.body.get("reply_to") == a.id)


async def _as(p, tool, **args):
    srv = mcp_server.build_server()
    tok, ptok = mcp_server._CALLER.set(p.channel), mcp_server._PRINCIPAL.set(p)
    try:
        res = await srv.call_tool(tool, args)
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)
    return json.loads(res.content[0].text)


async def _yes(body, edited=None):
    assert body["outcome"] == "pending" and len(body["cards"]) == 1, body
    return await gate.resolve(body["cards"][0], approved=True, edited=edited)


async def _define(name, fields, who="writer", **kw):
    return await _write("define_kind", {"name": name, "fields": fields, "description": f"a {name} for the X loop", **kw}, who)


async def _kinds_ready():
    """Refs point only to kinds that exist: the idea first, then the post that names it, then the idea again
    with its post (an "Update kind?" card)."""
    await _yes(await _define("idea", {k: v for k, v in IDEA.items() if k != "post"}))
    await _yes(await _define("x_post", POST))
    await _yes(await _define("idea", IDEA))


async def test_a_kind_is_a_card_and_exists_only_on_yes(tmp_path):
    await _fresh(tmp_path)
    idea = {k: v for k, v in IDEA.items() if k != "post"}     # no x_post kind yet to point to
    for who in ("writer", "owner"):                      # the owner's own token asks too
        body = await _define("idea", idea, who=who)
        assert body["outcome"] == "pending" and body["cards"]
        assert (await _write("remember", {"kind": "idea", "name": "a", "fields": GOOD}))["outcome"] == "invalid"
        assert (await mcp_server.pending_cards())[0]["title"] == "Save kind"
    assert await gate.resolve(body["cards"][0], approved=True) == "applied"
    w = json.loads(await mcp_server.world())
    assert [(k["kind"], k["one"], list(k["fields"])) for k in w["kinds"]] == [("ideas", "idea", list(idea))]
    again = await _define("idea", idea)
    assert again["outcome"] == "collapsed"
    changed = await _define("idea", {**idea, "pillar": {"type": "text"}})
    cards = await mcp_server.pending_cards()
    assert changed["outcome"] == "pending" and cards[0]["title"] == "Update kind"
    assert (await _write("forget", {"kind": "kind", "name": "ideas"}, who="owner"))["outcome"] == "invalid"


async def test_a_bad_definition_is_refused_with_the_reason(tmp_path):
    await _fresh(tmp_path)
    bad = [("person", IDEA, "reserved name: person"), ("rule", IDEA, "reserved name: rule"),
           ("Big Idea", IDEA, "bad name"), ("idea", {"x": {"type": "number"}}, "type must be one of"),
           ("idea", {"s": {"type": "enum"}}, "an enum needs `values`"),
           ("idea", {"p": {"type": "ref", "to": "x_post"}}, "a ref needs `to`"), ("idea", {}, "fields: a JSON object")]
    bad += [("goal", IDEA, "reserved name: goal"), ("deal", IDEA, "reserved name: deal")]
    for name, fields, why in bad:
        body = await _define(name, fields)
        assert body["outcome"] == "invalid" and why in body["text"] and not body["cards"], (name, body)
    assert "reserved name: goals" in (await _define("objective", IDEA, plural="goals"))["text"]
    assert not await store.get_structured("kinds.")


async def test_the_gate_checks_each_field_and_says_why(tmp_path):
    await _fresh(tmp_path)
    await _kinds_ready()
    cases = [({**GOOD, "mood": "x"}, "unknown field: mood"), ({**GOOD, "source": "not a link"}, "bad url: source"),
             ({**GOOD, "status": "maybe"}, "bad value: status (one of new, used, dropped)"),
             ({"title": "Agents forget"}, "missing required: angle, status"), ({**GOOD, "angle": 5}, "angle must be"),
             ({**GOOD, "post": "x-9999"}, "bad ref: post")]
    for fields, why in cases:
        body = await _write("remember", {"kind": "idea", "name": "agents forget", "fields": fields})
        assert body["outcome"] == "invalid" and why in body["text"] and not body["cards"], (fields, body)
    assert (await _write("remember", {"kind": "idea", "name": "a", "note": "free text"}))["outcome"] == "invalid"
    assert (await _write("remember", {"kind": "x_post", "name": "x-1205",
                                      "fields": {"url": "https://x.com/a/1", "posted": "5 Dec"}}))["text"].startswith(
        "refused: bad date: posted")
    assert not await store.get_structured("ideas.") and not await store.get_structured("x_posts.")


async def test_a_good_write_is_a_card_then_merges_clears_and_refs(tmp_path):
    await _fresh(tmp_path)
    await _kinds_ready()
    assert await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": GOOD})) == "applied"
    post = await _write("remember", {"kind": "x_post", "name": "x-1205",
                                     "fields": {"url": "https://x.com/a/1", "idea": "agents forget"}}, who="owner",
                        provenance="user")
    assert post["outcome"] == "applied"                  # a new record in the owner's own words, as for any kind
    held = json.loads((await store.get_structured("x_posts.x_1205"))[0].content)
    assert held == {"idea": "ideas.agents_forget", "url": "https://x.com/a/1"}
    upd = await _write("remember", {"kind": "ideas", "name": "agents forget",
                                    "fields": {"status": "used", "post": "x-1205", "source": None}})
    assert await _yes(upd) == "applied"
    idea = json.loads((await store.get_structured("ideas.agents_forget"))[0].content)
    assert idea == {**GOOD, "status": "used", "post": "x_posts.x_1205"}
    same = await _write("remember", {"kind": "idea", "name": "agents forget", "fields": {"status": "used"}})
    assert same["outcome"] == "collapsed" and not same["cards"]
    await store.delete_structured("x_posts.x_1205")      # the post the idea points to is forgotten
    assert await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": {"status": "new"}})) == "applied"
    assert json.loads((await store.get_structured("ideas.agents_forget"))[0].content)["post"] == "x_posts.x_1205"
    again = await _write("remember", {"kind": "idea", "name": "agents forget", "fields": {"post": "x-1205"}})
    assert again["outcome"] == "invalid" and "bad ref: post" in again["text"]   # a ref the caller sends is checked
    await _yes(await _define("idea", {k: v for k, v in IDEA.items() if k != "angle"}))
    await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": {"status": "dropped"}}))
    idea = json.loads((await store.get_structured("ideas.agents_forget"))[0].content)
    assert "angle" not in idea and idea["status"] == "dropped" and idea["post"] == "x_posts.x_1205"    # a field the kind no longer has leaves on the next write
    assert (await _write("forget", {"kind": "idea", "name": "agents forget"}, who="owner"))["outcome"] in ("pending", "retired")


async def test_a_card_says_a_kind_and_a_record_in_words(tmp_path):
    await _fresh(tmp_path)
    await _yes(await _define("idea", {k: v for k, v in IDEA.items() if k != "post"}))
    body = await _define("x_post", POST)
    (c,) = await mcp_server.pending_cards()
    assert c["question"] == ('Kind "x_post" (X posts): a x_post for the X loop. '
                             "Fields: url (url, required); posted (date); idea (ref to ideas).")
    assert c["json"] == {"proposed": {"one": "x_post", "description": "a x_post for the X loop",
                                      "fields": {**POST, "idea": {"type": "ref", "to": "ideas"}}}, "current": None}
    await _yes(body)
    await _define("idea", IDEA)                          # a change: the kind it replaces, in words too
    (c,) = await mcp_server.pending_cards()
    assert c["title"] == "Update kind" and c["current"].startswith('Kind "idea" (Ideas): a idea for the X loop. Fields: ')
    assert "status (enum: new | used | dropped, required)" in c["current"] and "post (ref to x_posts)" in c["question"]
    await _yes({"outcome": "pending", "cards": [c["card_id"]]})
    # a record: its fields in the kind's order, a ref by its record's name
    await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": GOOD}))
    await _write("remember", {"kind": "idea", "name": "agents forget", "fields": {"status": "used"}})
    await _write("remember", {"kind": "x_post", "name": "x-1205", "fields": {"url": "https://x.com/a/1", "idea": "agents forget"}})
    idea, post = await mcp_server.pending_cards()
    assert idea["current"] == "title: Agents forget; angle: a brain for your agents; status: new"
    assert idea["question"] == "title: Agents forget; angle: a brain for your agents; status: used"
    assert idea["json"]["proposed"] == {**GOOD, "status": "used"} and idea["json"]["current"] == GOOD
    assert post["question"] == "url: https://x.com/a/1; idea: Agents forget"
    assert "] title: Agents forget; angle: " in mcp_server.render_card(idea)          # `ken cards` and the digest too


async def test_a_card_on_a_built_in_kind_is_as_it_was(tmp_path):
    await _fresh(tmp_path)
    await _kinds_ready()
    async def keep(proposal, *, message, existing):
        return _judge.keep()
    await _write("remember", {"kind": "person", "name": "ruth", "note": '{"title": "Ruth runs ops"}'}, judge=keep)
    (c,) = await mcp_server.pending_cards()
    assert c["question"] == '{"title": "Ruth runs ops"}' and "json" not in c


async def test_a_built_in_kind_still_takes_an_empty_note(tmp_path):
    await _fresh(tmp_path)
    async def keep(proposal, *, message, existing):
        return _judge.keep()
    body = await _write("remember", {"kind": "asset", "name": "roadmap sheet", "url": "https://example.com/sheet"},
                        who="owner", provenance="user", judge=keep)
    assert body["outcome"] == "applied"
    (asset,) = await store.get_structured("assets.")
    assert asset.url == "https://example.com/sheet"


async def test_the_yes_checks_the_card_again(tmp_path):
    await _fresh(tmp_path)
    await _kinds_ready()
    # two kinds that wait with the same noun: the second yes finds the name taken, and saves nothing
    first, second = await _define("pulse", POST), await _define("pulse", POST, plural="pulse_notes")
    assert await _yes(first) == "applied"
    assert await _yes(second) == "failed" and await gate.open_ask(second["cards"][0]) is None
    assert not await store.get_structured("kinds.pulse_notes")
    # the record a ref names is forgotten while the card waits
    await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": GOOD}))
    post = await _write("remember", {"kind": "x_post", "name": "x-1205", "fields": {"url": "https://x.com/a/1", "idea": "agents forget"}})
    await store.delete_structured("ideas.agents_forget")
    assert await _yes(post) == "failed" and not await store.get_structured("x_posts.")


async def test_a_caller_that_may_not_read_learns_no_record_or_kind(tmp_path):
    await _fresh(tmp_path)
    await _kinds_ready()
    await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": GOOD}))
    # the ref is not looked up for it: a record that exists and one that does not give the same answer
    there = {"url": "https://x.com/a/1", "idea": "agents forget"}
    for idea in ("agents forget", "nobody here"):
        body = await _write("remember", {"kind": "x_post", "name": f"x {idea}", "fields": {**there, "idea": idea}}, who="grok")
        assert body["outcome"] == "pending", body
    assert (await _write("remember", {"kind": "x_post", "name": "x 3", "fields": {"url": "nope"}}, who="grok"))["text"] \
        == "refused: bad url: url; nothing changed"                        # the types are still checked
    cards = {c["kind"]: c["card_id"] for c in await mcp_server.pending_cards()}
    assert await gate.resolve(cards["x_posts.x_nobody_here"], approved=True) == "failed"   # the owner's yes checks it
    assert await gate.resolve(cards["x_posts.x_agents_forget"], approved=True) == "applied"
    # an unknown kind: the reason names the defined kinds only to a caller that may read them
    assert "defined: idea, x_post" in (await _write("remember", {"kind": "ghost", "name": "a", "note": "b"}))["text"]
    assert "idea" not in (await _write("remember", {"kind": "ghost", "name": "a", "note": "b"}, who="grok"))["text"]


async def test_a_bad_edit_on_the_card_keeps_it_open(tmp_path):
    await _fresh(tmp_path)
    await _kinds_ready()
    body = await _write("remember", {"kind": "idea", "name": "agents forget", "fields": GOOD})
    assert await gate.resolve(body["cards"][0], approved=True, edited='{"title": "x"}') == "edit_invalid"
    assert await gate.open_ask(body["cards"][0]) is not None and not await store.get_structured("ideas.")
    assert await _yes(body, edited=json.dumps({**GOOD, "status": "dropped"})) == "applied"
    assert json.loads((await store.get_structured("ideas."))[0].content)["status"] == "dropped"


async def test_plain_rights_cover_defined_kinds_and_scoped_ones_never(tmp_path, monkeypatch):
    await _fresh(tmp_path)
    await _kinds_ready()
    await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": GOOD}))
    assert (await _write("define_kind", {"name": "deal", "fields": POST}, who="hr"))["outcome"] == "forbidden"
    assert (await _as(HR, "define_kind", name="deal", fields=json.dumps(POST)))["outcome"] == "forbidden"
    assert (await _write("remember", {"kind": "idea", "name": "b", "fields": GOOD}, who="hr"))["outcome"] == "forbidden"
    assert (await _write("remember", {"kind": "idea", "name": "b", "fields": GOOD}, who="grok"))["outcome"] == "pending"
    w = await _as(HR, "world")
    assert w["kinds"] == [] and "ideas" not in w["counts"]
    assert (await _as(HR, "find", query="agents forget"))["beliefs"] == []
    assert (await _as(HR, "who_is", name="agents forget", kind="idea"))["known"] is False

    # a write-only caller reads why its own write was refused, and nothing else
    async def answered(kind, text, **kw):
        return {"text": answered.text, "outcome": answered.outcome, "cards": [], "result": []}
    monkeypatch.setattr(mcp_server, "_post", answered)
    grok = principals.Principal("grok", frozenset({"propose"}))
    answered.text, answered.outcome = "refused: bad url: source; nothing changed", "invalid"
    assert (await _as(grok, "remember", kind="idea", name="c", fields="{}"))["text"] == answered.text
    answered.text, answered.outcome = "Agents forget: not saved yet", "pending"
    assert "text" not in await _as(grok, "remember", kind="idea", name="c", fields="{}")


async def test_reads_show_a_defined_kind(tmp_path):
    await _fresh(tmp_path)
    with db.at(now_ms() - 3 * 86_400_000):              # the kinds were defined before the dated write below
        await _kinds_ready()
    then = (datetime.now() - timedelta(days=2)).date().isoformat()
    first = await _write("remember", {"kind": "idea", "name": "agents forget", "fields": GOOD, "at": then},
                         who="owner", provenance="user")
    assert first["outcome"] == "applied"
    await _yes(await _write("remember", {"kind": "idea", "name": "agents forget", "fields": {"status": "used"}}))
    who = await _as(WRITER, "who_is", name="agents forget", kind="idea")
    assert who["kind"] == "idea" and who["fields"]["status"] == "used" and "note" not in who
    assert len(who["history"]) == 2
    assert (await _as(WRITER, "who_is", name="agents forget"))["fields"]["title"] == "Agents forget"
    old = await _as(principals.OWNER, "who_is", name="agents forget", kind="idea",
                    as_of=(datetime.now() - timedelta(days=1)).date().isoformat())
    assert old["fields"]["status"] == "new"
    hit = (await _as(WRITER, "find", query="brain agents"))["beliefs"]
    assert [b["kind"] for b in hit] == ["ideas.agents_forget"] and hit[0]["fields"]["angle"] == "a brain for your agents"
    w = await _as(WRITER, "world")
    ideas = next(k for k in w["kinds"] if k["kind"] == "ideas")
    assert [r["fields"]["status"] for r in ideas["rows"]] == ["used"] and w["counts"]["ideas"] == 1
    long = {"title": "Long one", "angle": "word " * 300, "status": "new"}
    await _yes(await _write("remember", {"kind": "idea", "name": "long one", "fields": long}))
    row = next(r for k in json.loads(await mcp_server.world())["kinds"] for r in k["rows"] if r["name"] == "long one")
    assert len(row["fields"]["angle"]) <= mcp_server.WORLD_NOTE + 2 and row["fields"]["angle"].endswith(" …")
    small = json.loads(await mcp_server.world(budget_chars=500))
    assert small["truncated"] and all("fields" not in r for k in small["kinds"] for r in k["rows"])
    tid, _ = await store.add_task("draft a post from agents forget", gate.Provenance.USER_STATED)
    rel = (await _as(WRITER, "get_context", task_id=tid))["related"]
    assert rel[0]["kind"] == "idea" and rel[0]["fields"]["status"] == "used"


# ── the owner's own kind: PUT /kinds/<plural> (the Ledger's form), saved at once with no card ──

async def _put(c, plural, body, token="owner-secret"):
    """PUT /kinds/<plural> while an engine runs the inbox (the route waits for the engine's answer)."""
    eng = Engine()
    eng.judge = _NoJudge()
    req = asyncio.create_task(c.put(f"/kinds/{plural}", headers={"authorization": f"Bearer {token}"}, json=body))
    while not req.done():
        await eng.pump_inbox()
        await asyncio.sleep(0.02)
    return req.result()


@pytest.fixture
async def http(tmp_path):
    await _fresh(tmp_path)
    app = mcp_server.http_app("owner-secret")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        yield c


def _kind(fields, one="idea", **kw):
    return {"one": one, "description": f"a {one} for the X loop", "fields": fields, **kw}


async def test_the_owner_saves_a_kind_at_once_and_changes_it(http):
    idea = {k: v for k, v in IDEA.items() if k != "post"}
    r = await _put(http, "ideas", _kind(idea, new=True))
    assert (r.status_code, r.json()) == (200, {"kind": "ideas", "outcome": "applied"})
    assert await mcp_server.pending_cards() == []                          # no card: the owner's own edit
    w = json.loads(await mcp_server.world())
    assert [(k["kind"], k["one"], list(k["fields"])) for k in w["kinds"]] == [("ideas", "idea", list(idea))]
    (row,) = await store.history("structured", "kinds.ideas", 5)
    assert (row["principal"], row["provenance"]) == ("owner", "user_instructed")
    r = await _put(http, "ideas", _kind({**idea, "pillar": {"type": "text"}}))   # a change: no card either
    assert r.json()["outcome"] == "applied" and await mcp_server.pending_cards() == []
    assert "pillar" in json.loads(await mcp_server.world())["kinds"][0]["fields"]
    assert (await _put(http, "ideas", _kind({**idea, "pillar": {"type": "text"}}))).json()["outcome"] == "collapsed"
    r = await _put(http, "ideas", _kind(idea, new=True))                   # Add a kind never changes one that exists
    assert r.status_code == 409 and "exists" in r.json()["error"]
    assert "pillar" in json.loads(await mcp_server.world())["kinds"][0]["fields"]
    # a ref to another kind, then a ref to this one
    r = await _put(http, "x_posts", _kind({**POST, "idea": {"type": "ref", "to": "ideas"}}, one="x_post"))
    assert r.json()["outcome"] == "applied"
    assert (await _put(http, "ideas", _kind(IDEA))).json()["outcome"] == "applied"


async def test_a_bad_kind_says_why_and_saves_nothing(http):
    bad = [("people", _kind(IDEA, one="person"), "reserved name: people"),           # a built-in kind never changes
           ("tasks", _kind(IDEA, one="task"), "reserved name: tasks"),
           ("ideas", _kind({"x": {"type": "number"}}), "x: type must be one of"),
           ("ideas", _kind({"s": {"type": "enum", "values": []}}), "an enum needs `values`"),
           ("ideas", _kind({"p": {"type": "ref", "to": "ghosts"}}), "p: a ref needs `to`"),
           ("ideas", _kind({}), "fields: a JSON object")]
    for plural, body, why in bad:
        r = await _put(http, plural, body)
        assert r.status_code == 400 and why in r.json()["error"], (plural, r.json())
    r = await http.put("/kinds/ideas", headers={"authorization": "Bearer owner-secret"}, json={**_kind(IDEA), "x": 1})
    assert r.status_code == 400 and "send JSON" in r.json()["error"]
    assert not await store.get_structured("kinds.") and await mcp_server.pending_cards() == []


async def test_only_the_owner_saves_a_kind_at_once(http):
    reader, _ = await principals.add("reader", ["read"])
    agent, _ = await principals.add("agent", ["read", "propose", "as-owner"])
    for tok in (reader, agent):
        r = await http.put("/kinds/ideas", headers={"authorization": f"Bearer {tok}"}, json=_kind(IDEA))
        assert r.status_code == 403
    out = await _write("save_kind", {"plural": "ideas", "name": "idea", "fields": IDEA, "description": "x"}, who="writer")
    assert out["outcome"] == "forbidden"                                   # the engine refuses it too
    assert not await store.get_structured("kinds.")
