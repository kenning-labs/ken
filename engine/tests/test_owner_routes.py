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
          ("DELETE", "/tokens/coder", None), ("POST", "/secret-check", {"text": "hello"})]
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
    strong, _ = await principals.add("strong", list(principals.RIGHTS))     # every right is still not the owner
    for method, path, body in ROUTES:
        assert (await _send(client, method, path, body, {})).status_code == 401, path
        assert (await _send(client, method, path, body, AGENT)).status_code == 403, path
        r = await _send(client, method, path, body, {"authorization": f"Bearer {strong}"})
        assert r.status_code == 403, path
    assert [p["id"] for p in await principals.listing()] == ["strong"]        # the refused add made nothing
    assert (await client.get("/t/owner-secret/tokens")).status_code == 200   # the owner's path token is the owner


async def test_a_new_token_is_shown_once_and_stored_as_its_hash(client):
    r = await client.post("/tokens", headers=OWNER, json={"name": "coder", "rights": ["read:tasks", "propose:tasks"]})
    assert r.status_code == 201, r.text
    new = r.json()
    assert new["name"] == "coder" and len(new["token"]) >= 32
    assert new["id"] == hashlib.sha256(new["token"].encode()).hexdigest()[:8]
    listed = await client.get("/tokens", headers=OWNER)
    assert listed.json() == {"principals": [{"id": "coder", "rights": ["propose:tasks", "read:tasks"], "revoked": False,
                                             "tokens": [{"id": new["id"], "revoked": False}]}]}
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
                 {"name": "coder", "rights": "read"}, {"name": "coder"}):
        r = await client.post("/tokens", headers=OWNER, json=body)
        assert r.status_code == 400 and r.json()["error"], (body, r.text)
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
