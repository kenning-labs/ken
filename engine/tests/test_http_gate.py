"""The HTTP front door's gate (mcp_server.http_app): what answers with no token, with a wrong one, and on a
tokenless engine. Moved from the web UI's tests when the web UI went."""
import httpx
import pytest

from ken import db, mcp_server

OWNER_TOKEN = "owner-secret"
OWNER = {"authorization": f"Bearer {OWNER_TOKEN}"}


@pytest.fixture
async def world(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()


def _client(app, scheme: str = "http", host: str = "127.0.0.1:8765") -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=f"{scheme}://{host}")


def _app(token: str | None = OWNER_TOKEN):
    return mcp_server.http_app(token)


async def test_the_engine_routes_need_a_token_and_nothing_else_answers(world):
    wellknown = ("/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server")
    async with _client(_app()) as c:
        for path in ("/", "/threads", "/tokens", "/mcp", "/login", "/index.html"):
            assert (await c.get(path)).status_code == 401, path      # with no token: nothing is public
        for path in wellknown:                                       # the OAuth sign-in's documents: public
            r = await c.get(path)
            assert r.status_code == 200 and r.json(), path
        assert (await c.post("/mcp", json={})).status_code == 401
        assert (await c.get("/threads", headers={"x-ken-ui": "1", "cookie": "ken_session=x"})).status_code == 401
        assert (await c.get("/threads", headers=OWNER)).json() == {"threads": []}
        for path in ("/", "/ledger", "/tokens", "/login", "/mcp/x", "/.well-known/x"):   # no such route: 404
            assert (await c.get(path, headers=OWNER)).status_code == 404, path
        for method, path in (("POST", "/tokens"), ("PUT", "/kinds/ideas"), ("POST", "/login"), ("POST", "/")):
            assert (await c.request(method, path, headers=OWNER, json={})).status_code == 404, (method, path)
        assert (await c.get("/turns/t1/stop", headers=OWNER)).status_code == 405      # a route with another method
        r = await c.post("/mcp/", headers=OWNER, json={})                     # the trailing slash: a redirect
        assert r.status_code == 307 and r.headers["location"].endswith("/mcp")
        r = await c.get("/threads/", headers=OWNER)
        assert r.status_code == 307 and r.headers["location"].endswith("/threads")
        assert (await c.get("/%00x", headers=OWNER)).status_code == 400      # a control character: before any route


async def test_a_wrong_authorization_is_refused(world):
    async with _client(_app()) as c:
        for bad in ("Bearer junk", "Basic eA==", "junk", f"Bearer {OWNER_TOKEN}x"):
            assert (await c.get("/threads", headers={"authorization": bad})).status_code == 401, bad
        assert (await c.get("/threads", headers=OWNER)).status_code == 200


async def test_a_tokenless_loopback_engine_answers_the_owner(world):
    async with _client(_app(None)) as c:
        assert (await c.get("/threads")).json() == {"threads": []}           # every caller is the owner, as before
        assert (await c.get("/")).status_code == 404


async def test_a_tokenless_engine_answers_only_its_own_machine(world):
    async with _client(_app(None)) as c:
        for host in ("127.0.0.1:8765", "localhost:5173", "localhost", "[::1]:8765", "LOCALHOST:1"):
            r = await c.get("/threads", headers={"host": host})
            assert r.status_code == 200, host
        for host in ("evil.example", "evil.example:8765", "127.0.0.1.evil.example", "[::1].evil", "10.0.0.5:8765"):
            r = await c.get("/threads", headers={"host": host})           # DNS rebinding: refused
            assert r.status_code == 403 and "http.token" in r.text, host
        for path in ("/", "/threads"):
            r = await c.get(path, headers={"sec-fetch-site": "cross-site"})   # a page on another site
            assert r.status_code == 403, path
        r = await c.post("/mcp", content=b"{}", headers={"sec-fetch-site": "cross-site"})
        assert r.status_code == 403
        assert (await c.get("/threads", headers={"sec-fetch-site": "same-origin"})).status_code == 200
    async with _client(_app(), host="ken.example.com") as c:                # a token: any Host, as before
        r = await c.get("/threads", headers={**OWNER, "sec-fetch-site": "cross-site"})
        assert r.status_code == 200
