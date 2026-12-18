"""The owner's HTTP routes: the callers and their tokens (`/tokens`), and the secret check (`/secret-check`).
Only the owner principal may use them; a new token is in one answer only and stored as its sha256."""
import hashlib
import json

import httpx
import pytest

from ken import db, mcp_server, principals

OWNER = {"authorization": "Bearer owner-secret"}
AGENT = {"authorization": "Bearer agent-secret"}
ROUTES = [("GET", "/tokens", None), ("POST", "/tokens", {"name": "coder", "rights": ["read:tasks"]}),
          ("PATCH", "/tokens/coder", {"rights": ["read"]}), ("DELETE", "/tokens/coder", None),
          ("POST", "/secret-check", {"text": "hello"}),
          ("PUT", "/kinds/ideas", {"one": "idea", "description": "an idea", "fields": {"title": {"type": "text"}}}),
          ("POST", "/turns", {"text": "what is open?"}), ("GET", "/turns", None), ("GET", "/turns/t1", None),
          ("POST", "/turns/t1/stop", None), ("POST", "/turns/t1/thumb", {"thumb": "up"}), ("GET", "/threads", None)]
KEY = "sk-" + "Ab3" * 12          # fictional: the shape of an API key


@pytest.fixture
async def client(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    (tmp_path / "config.yaml").write_text("http:\n  agent_tokens: {agents: agent-secret}\n")
    app = mcp_server.http_app("owner-secret", agent_tokens={"agents": "agent-secret"})
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        yield c


async def _send(c, method, path, body, headers):
    return await c.request(method, path, headers=headers, content=json.dumps(body) if body else None)


async def test_only_the_owner_may_use_them(client):
    assert {f"{m} {p}".replace("/coder", "/{name}").replace("/t1", "/{turn_id}").replace("/ideas", "/{plural}")
            for m, p, _ in ROUTES} == mcp_server.OWNER_ROUTES   # each one is tried
    strong, _ = await principals.add("strong", list(principals.RIGHTS))     # every right is still not the owner
    for method, path, body in ROUTES:
        assert (await _send(client, method, path, body, {})).status_code == 401, path
        assert (await _send(client, method, path, body, AGENT)).status_code == 403, path
        r = await _send(client, method, path, body, {"authorization": f"Bearer {strong}"})
        assert r.status_code == 403, path
    assert [p["id"] for p in await principals.listing()] == ["strong"]        # the refused add made nothing
    assert (await client.get("/t/owner-secret/tokens")).status_code == 200   # the owner's path token is the owner


async def test_a_new_token_is_shown_once_and_stored_as_its_hash(client):
    r = await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read:tasks", "propose:tasks"],
                                                          "platform": " Claude Code "})
    assert r.status_code == 201, r.text
    new = r.json()
    assert new["name"] == "coder" and len(new["token"]) >= 32
    assert new["id"] == hashlib.sha256(new["token"].encode()).hexdigest()[:8]
    listed = await client.get("/tokens", headers=OWNER)
    (made,) = listed.json()["principals"]
    assert made.pop("created_at") > 0
    assert made == {"id": "coder", "rights": ["propose:tasks", "read:tasks"], "revoked": False, "platform": "Claude Code",
                    "revoked_at": None, "paused": False, "paused_at": None, "proposed_by": None,
                    "tokens": [{"id": new["id"], "revoked": False, "last_used_at": None}]}
    full_hash = hashlib.sha256(new["token"].encode()).hexdigest()
    assert new["token"] not in listed.text and full_hash not in listed.text  # no secret, no hash
    async with db.get_db() as c:
        rows = [dict(r) for r in await (await c.execute("SELECT * FROM tokens")).fetchall()]
    assert [r["hash"] for r in rows] == [full_hash] and new["token"] not in json.dumps(rows)
    me = {"authorization": f"Bearer {new['token']}"}
    assert (await client.get("/today", headers=me)).status_code == 200    # the token works with its rights
    assert (await client.get("/tokens", headers=me)).status_code == 403


async def test_bad_rights_and_bad_names_are_refused_and_nothing_is_made(client):
    for body in ({"name": "coder", "rights": ["read:secrets"]}, {"name": "Bad Name", "rights": ["read"]},
                 {"name": "owner", "rights": ["read"]}, {"name": "agents", "rights": ["read"]},
                 {"name": "coder", "rights": "read"}, {"name": "coder"},
                 {"name": "coder", "rights": ["read"], "platform": "x" * 41}, {"name": "coder", "rights": ["read"], "platform": 7}):
        r = await client.post("/tokens", headers=OWNER, json=body)
        assert r.status_code == 400 and r.json()["error"], (body, r.text)
        assert "--" not in r.json()["error"]                                # HTTP words, not the CLI's flags
    r = await client.post("/tokens", headers=OWNER, json={"name": "coder"})
    assert r.json()["error"] == "a new name needs rights"
    r = await client.post("/tokens", headers=OWNER, content=b"not json")
    assert r.status_code == 400
    assert await principals.listing() == []


async def test_revoke_one_token_then_the_principal(client):
    first = (await client.post("/tokens", headers=OWNER, json={"name": "phone", "rights": ["read"]})).json()
    second = (await client.post("/tokens", headers=OWNER, json={"name": "phone"})).json()   # rotation: same rights
    r = await client.delete(f"/tokens/phone?token={first['id']}", headers=OWNER)
    assert r.status_code == 200 and r.json() == {"revoked": True}
    assert (await client.get("/today", headers={"authorization": f"Bearer {first['token']}"})).status_code == 401
    assert (await client.get("/today", headers={"authorization": f"Bearer {second['token']}"})).status_code == 200
    r = await client.delete("/tokens/phone", headers=OWNER)
    assert r.status_code == 200 and r.json() == {"revoked": True}
    assert (await client.get("/today", headers={"authorization": f"Bearer {second['token']}"})).status_code == 401
    r = await client.delete("/tokens/phone", headers=OWNER)
    assert r.status_code == 404 and r.json() == {"revoked": False}         # nothing left to revoke


async def test_patch_changes_the_rights_of_every_token_and_shows_no_secret(client):
    made = (await client.post("/tokens", headers=OWNER, json={"name": "writer", "rights": ["read", "propose"]})).json()
    r = await client.patch("/tokens/writer", headers=OWNER, json={"rights": ["read:preferences", "propose:tasks"]})
    assert r.status_code == 200 and r.json() == {"name": "writer", "rights": ["propose:tasks", "read:preferences"]}
    assert (await principals.by_token(made["token"])).rights == frozenset({"read:preferences", "propose:tasks"})
    listed = await client.get("/tokens", headers=OWNER)
    assert listed.json()["principals"][0]["rights"] == ["propose:tasks", "read:preferences"]
    assert len(listed.json()["principals"][0]["tokens"]) == 1                 # no new token
    full_hash = hashlib.sha256(made["token"].encode()).hexdigest()
    for text in (r.text, listed.text):
        assert made["token"] not in text and full_hash not in text and "token\":" not in text.replace(" ", "")


async def test_patch_refuses_bad_rights_an_unknown_name_and_an_agent(client):
    made = (await client.post("/tokens", headers=OWNER, json={"name": "writer", "rights": ["read"]})).json()
    for body in ({"rights": ["read:secrets"]}, {"rights": []}, {"rights": "read"}, {}, {"rights": ["read"], "name": "x"}):
        r = await client.patch("/tokens/writer", headers=OWNER, json=body)
        assert r.status_code == 400 and r.json()["error"], (body, r.text)
    r = await client.patch("/tokens/writer", headers=OWNER, content=b"not json")
    assert r.status_code == 400
    for name in ("nobody", "owner", "agents"):                              # unknown, the owner, an agent in config
        assert (await client.patch(f"/tokens/{name}", headers=OWNER, json={"rights": ["read"]})).status_code == 404
    me = {"authorization": f"Bearer {made['token']}"}
    assert (await client.patch("/tokens/writer", headers=me, json={"rights": ["read", "decide"]})).status_code == 403
    assert (await client.patch("/tokens/writer", headers=AGENT, json={"rights": ["read", "decide"]})).status_code == 403
    assert (await principals.by_token(made["token"])).rights == frozenset({"read"})    # nothing changed
    await client.delete("/tokens/writer", headers=OWNER)
    r = await client.patch("/tokens/writer", headers=OWNER, json={"rights": ["read"]})
    assert r.status_code == 404                                              # a revoked name stays revoked


async def test_plug_in_refuses_a_live_name_and_never_makes_a_second_token(client):
    await client.post("/tokens", headers=OWNER, json={"name": "writer", "rights": ["read"]})
    r = await client.post("/tokens", headers=OWNER, json={"name": "writer", "rights": ["read"], "new": True})
    assert r.status_code == 409 and r.json()["error"] == "'writer' is in use; choose another name" and "token" not in r.json()
    (writer,) = (await client.get("/tokens", headers=OWNER)).json()["principals"]
    assert len(writer["tokens"]) == 1
    assert (await client.post("/tokens", headers=OWNER, json={"name": "fresh", "rights": ["read"], "new": True})).status_code == 201


async def test_a_revoked_name_is_plugged_in_again_and_its_old_tokens_stay_revoked(client):
    first = (await client.post("/tokens", headers=OWNER, json={"name": "notes", "rights": ["read", "propose"],
                                                               "platform": "Claude Code", "new": True})).json()
    was = (await client.get("/tokens", headers=OWNER)).json()["principals"][0]["created_at"]
    await client.delete("/tokens/notes", headers=OWNER)
    r = await client.post("/tokens", headers=OWNER, json={"name": "notes", "new": True})
    assert r.status_code == 400 and await principals.resolve("notes") is None   # rights are required, as for a new name
    r = await client.post("/tokens", headers=OWNER, json={"name": "notes", "rights": ["propose"], "platform": "Grok Bot",
                                                          "new": True})          # the web UI's Plug in
    assert r.status_code == 201, r.text
    second = r.json()
    (notes,) = (await client.get("/tokens", headers=OWNER)).json()["principals"]
    assert (notes["revoked"], notes["revoked_at"], notes["rights"], notes["platform"]) == (False, None, ["propose"], "Grok Bot")
    assert notes["created_at"] >= was
    assert {t["id"]: t["revoked"] for t in notes["tokens"]} == {first["id"]: True, second["id"]: False}
    assert (await principals.by_token(second["token"])).rights == frozenset({"propose"})
    assert await principals.by_token(first["token"]) is None                    # the old token: still no rights
    assert (await client.get("/today", headers={"authorization": f"Bearer {first['token']}"})).status_code == 401
    r = await client.post("/tokens", headers=OWNER, json={"name": "notes", "rights": ["propose"], "new": True})
    assert r.status_code == 409                                                 # live again: in use, as any live name

    await principals.revoke("notes")                                            # and again, as `ken token add` does it
    with pytest.raises(ValueError, match="give --rights"):
        await principals.add("notes", None)
    third, tid = await principals.add("notes", ["read"])
    assert (await principals.by_token(third)).rights == frozenset({"read"})
    assert await principals.by_token(first["token"]) is None and await principals.by_token(second["token"]) is None
    async with db.get_db() as c:
        rows = [json.loads(r["reason"]) for r in await (await c.execute(
            "SELECT reason FROM audit WHERE kind='token_added' AND ref='notes' ORDER BY rowid")).fetchall()]
    assert rows == [                                                            # the history tells the lives apart
        {"token": first["id"], "platform": "Claude Code", "to": ["propose", "read"]},
        {"token": second["id"], "platform": "Grok Bot", "from": ["propose", "read"], "to": ["propose"], "revived": True},
        {"token": tid, "platform": None, "from": ["propose"], "to": ["read"], "revived": True}]


async def test_each_change_to_who_may_call_leaves_an_audit_row(client):
    made = (await client.post("/tokens", headers=OWNER, json={"name": "writer", "rights": ["read"],
                                                              "platform": "Paperclip"})).json()
    await client.patch("/tokens/writer", headers=OWNER, json={"rights": ["propose"]})
    await client.delete("/tokens/writer", headers=OWNER)
    async with db.get_db() as c:
        rows = [dict(r) for r in await (await c.execute(
            "SELECT kind, ref, reason, principal FROM audit WHERE kind IN ('token_added', 'rights', 'token_revoked') "
            "ORDER BY rowid")).fetchall()]
    assert [(r["kind"], r["ref"], r["principal"]) for r in rows] == [
        ("token_added", "writer", "owner"), ("rights", "writer", "owner"), ("token_revoked", "writer", "owner")]
    assert json.loads(rows[0]["reason"]) == {"token": made["id"], "platform": "Paperclip", "to": ["read"]}
    assert json.loads(rows[1]["reason"]) == {"from": ["read"], "to": ["propose"]}
    assert json.loads(rows[2]["reason"]) == {"token": None}
    assert made["token"] not in json.dumps(rows)                             # the secret is never written there


async def test_the_secret_check_names_the_kind_and_never_echoes_the_text(client):
    r = await client.post("/secret-check", headers=OWNER, json={"text": f"my key is {KEY}"})
    assert r.status_code == 200 and r.json() == {"secret": "api_key"}
    assert KEY not in r.text
    r = await client.post("/secret-check", headers=OWNER, json={"text": "call Mira about the launch on Friday"})
    assert r.json() == {"secret": None}
    for bad in (b"my key is " + KEY.encode(), json.dumps({"text": [KEY]}).encode(), b"[" * 5000):
        r = await client.post("/secret-check", headers=OWNER, content=bad)
        assert r.status_code == 400 and KEY not in r.text
    r = await client.post("/secret-check", headers=AGENT, json={"text": KEY})
    assert r.status_code == 403 and KEY not in r.text


async def test_an_existing_name_gets_a_token_with_its_own_rights_only(client):
    first = (await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read:tasks"]})).json()
    r = await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read", "decide", "as-owner"]})
    assert r.status_code == 409 and "revoke it or use a new name" in r.json()["error"]
    assert (await principals.by_token(first["token"])).rights == frozenset({"read:tasks"})   # the first token kept its rights
    r = await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read:tasks", "read:tasks"]})
    assert r.status_code == 201                                             # the same rights: one more token
    r = await client.post("/tokens", headers=OWNER, json={"name": "coder"})
    assert r.status_code == 201                                             # no rights: one more token with its rights
    assert (await principals.by_token(r.json()["token"])).rights == frozenset({"read:tasks"})
    assert len((await client.get("/tokens", headers=OWNER)).json()["principals"][0]["tokens"]) == 3


async def test_with_no_token_anywhere_no_caller_is_the_owner_of_these_routes(tmp_path):
    """A tokenless engine (loopback, gate off) treats every caller as the owner: a web page's simple form post
    must not mint the first token, nor use the check."""
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    app = mcp_server.http_app(None)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8765") as c:
        r = await c.post("/tokens", headers={"content-type": "text/plain", "origin": "https://evil.example"},
                         content=json.dumps({"name": "evil", "rights": ["read", "as-owner"]}))
        assert r.status_code == 403 and "ken token add" in r.json()["error"]
        for method, path, body in ROUTES:
            if path.startswith(("/turns", "/threads")):   # Ask is open here, as /mcp is, but a simple post is not JSON
                want = 200 if method == "GET" and path in ("/turns", "/threads") else 404 if method == "GET" else 415
                assert (await _send(c, method, path, body, {"content-type": "text/plain"})).status_code == want, path
                continue
            assert (await _send(c, method, path, body, {})).status_code == 403, path
        assert (await c.get("/today")).status_code == 200                   # the tokenless owner keeps the rest
    assert await principals.listing() == [] and not await principals.any_token()
    await principals.add("phone", ["read"])                                 # the CLI makes the first token
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=mcp_server.http_app(None)), base_url="http://t") as c:
        assert (await c.get("/tokens")).status_code == 401                 # now the gate is on: a Bearer is needed


async def test_a_paused_agent_is_refused_on_every_call_until_the_owner_resumes_it(client):
    made = (await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read", "propose"]})).json()
    me = {"authorization": f"Bearer {made['token']}"}
    calls = (("GET", "/today"), ("GET", "/pending"), ("POST", "/"), ("POST", "/mcp"))
    assert (await client.get("/today", headers=me)).status_code == 200
    for who in (me, AGENT, {}):                                              # only the owner pauses
        assert (await client.patch("/tokens/coder", headers=who, json={"paused": True})).status_code in (401, 403)
    r = await client.patch("/tokens/coder", headers=OWNER, json={"paused": True})
    assert r.status_code == 200 and r.json() == {"name": "coder", "paused": True}
    for method, path in calls:                                               # every call, the MCP endpoint too
        r = await client.request(method, path, headers=me, content=b"hello")
        assert r.status_code == 403 and "paused by the owner" in r.text, (path, r.status_code, r.text)
    (p,) = (await client.get("/tokens", headers=OWNER)).json()["principals"]
    assert p["paused"] and p["paused_at"] and p["rights"] == ["propose", "read"] and not p["revoked"]
    assert [t["revoked"] for t in p["tokens"]] == [False]                    # its token and rights stay
    assert (await client.patch("/tokens/coder", headers=me, json={"paused": False})).status_code == 403
    r = await client.patch("/tokens/coder", headers=OWNER, json={"paused": False})
    assert r.status_code == 200 and r.json() == {"name": "coder", "paused": False}
    for method, path in calls[:3]:                                           # the same token works again
        assert (await client.request(method, path, headers=me, content=b"hello")).status_code == 200, path
    assert not (await client.get("/tokens", headers=OWNER)).json()["principals"][0]["paused"]
    for body in ({"paused": "yes"}, {"paused": True, "rights": ["read"]}):
        assert (await client.patch("/tokens/coder", headers=OWNER, json=body)).status_code == 400, body
    assert (await client.patch("/tokens/nobody", headers=OWNER, json={"paused": True})).status_code == 404
    async with db.get_db() as c:
        rows = [(r["kind"], r["principal"]) for r in await (await c.execute(
            "SELECT kind, principal FROM audit WHERE kind IN ('paused', 'resumed') AND ref='coder' ORDER BY rowid")).fetchall()]
    assert rows == [("paused", "owner"), ("resumed", "owner")]


async def test_a_revoked_paused_name_comes_back_live(client):
    await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read"]})
    await client.patch("/tokens/coder", headers=OWNER, json={"paused": True})
    await client.delete("/tokens/coder", headers=OWNER)
    assert (await client.patch("/tokens/coder", headers=OWNER, json={"paused": False})).status_code == 404
    made = (await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read"], "new": True})).json()
    assert (await client.get("/today", headers={"authorization": f"Bearer {made['token']}"})).status_code == 200
