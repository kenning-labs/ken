"""The web UI on the HTTP front door: its files (to anyone), and the owner's login. A session cookie
is the owner only together with the X-Ken-UI header, so a page on another site cannot use it."""
import asyncio
import contextlib
import json
import os
import re

import httpx
import pytest

from ken import db, mcp_server, principals, webui

OWNER_TOKEN = "owner-secret"
AGENT = {"authorization": "Bearer agent-secret"}
UI = {"x-ken-ui": "1"}
INDEX = ('<!doctype html><html><head><title>Ken</title></head><body><div id="root"></div>'
         '<script type="module" src="/assets/index-abc123.js"></script></body></html>')
MCP_URL, ACCOUNT_URL = "https://api.kenninglabs.com/u/u-abc123/mcp", "https://app.kenninglabs.com/account"


@pytest.fixture
async def world(tmp_path, monkeypatch):
    """A fresh store, a fake build in `webui.DIST`, and a frozen clock (`clock[0]`, ms)."""
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    dist = tmp_path / "web"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(INDEX)
    (dist / "assets" / "index-abc123.js").write_text("console.log('ken')")
    (dist / "assets" / "inter-latin-x1.woff2").write_bytes(b"wOF2")
    (dist / "favicon.svg").write_text("<svg/>")
    (tmp_path / "secret.txt").write_text("not for the web")
    monkeypatch.setattr(webui, "DIST", dist)
    clock = [1_000_000]
    monkeypatch.setattr(mcp_server, "real_ms", lambda: clock[0])
    return dist, clock


def _client(app, scheme: str = "http", host: str = "127.0.0.1:8765") -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=f"{scheme}://{host}")


def _app(token: str | None = OWNER_TOKEN):
    return mcp_server.http_app(token, agent_tokens={"agents": "agent-secret"} if token else {})


async def _login(c) -> str:
    r = await c.post("/login", json={"token": OWNER_TOKEN})
    assert r.status_code == 200, r.text
    c.cookies.clear()                                  # each test sends the cookie by hand
    return r.cookies[mcp_server.SESSION_COOKIE]


def _session(sid: str) -> dict:
    return {"cookie": f"{mcp_server.SESSION_COOKIE}={sid}"}


@contextlib.asynccontextmanager
async def _running(app):
    """The app's lifespan (the MCP session manager), as a server runs it."""
    to_app, from_app = asyncio.Queue(), asyncio.Queue()
    task = asyncio.create_task(app({"type": "lifespan", "asgi": {"version": "3.0"}, "state": {}},
                                   to_app.get, from_app.put))
    await to_app.put({"type": "lifespan.startup"})
    assert (await from_app.get())["type"] == "lifespan.startup.complete"
    try:
        yield
    finally:
        await to_app.put({"type": "lifespan.shutdown"})
        await from_app.get()
        await task


# ── the files ─────────────────────────────────────────────────────────────────

async def test_the_files_are_served_to_anyone_with_their_type_and_cache(world):
    async with _client(_app()) as c:
        r = await c.get("/")
        assert r.status_code == 200 and r.text == INDEX
        assert r.headers["content-type"].startswith("text/html") and r.headers["cache-control"] == "no-cache"
        assert r.headers["x-frame-options"] == "DENY" and r.headers["x-content-type-options"] == "nosniff"
        r = await c.get("/assets/index-abc123.js")
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/javascript")
        assert r.headers["cache-control"] == "public, max-age=31536000, immutable"   # hashed: cached for good
        r = await c.get("/assets/inter-latin-x1.woff2")
        assert r.headers["content-type"] == "font/woff2" and "immutable" in r.headers["cache-control"]
        r = await c.get("/favicon.svg")
        assert r.headers["content-type"].startswith("image/svg+xml") and r.headers["cache-control"] == "no-cache"
        assert (await c.head("/")).status_code == 200


async def test_an_app_route_falls_back_to_the_index_and_a_missing_file_does_not(world):
    async with _client(_app()) as c:
        for path in ("/ledger", "/ledger/people/mira-tan", "/settings/", "/login"):
            r = await c.get(path)
            assert r.status_code == 200 and r.text == INDEX and r.headers["cache-control"] == "no-cache", path
        for path in ("/assets/gone-123.js", "/favicon.ico", "/assets/..%2F..%2Fsecret.txt"):
            r = await c.get(path)
            assert r.status_code == 404 and "not for the web" not in r.text, path
        assert (await c.get("/%00x")).status_code == 400      # a control character: refused before any route


async def test_the_engine_routes_are_unchanged(world):
    wellknown = ("/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server")
    async with _client(_app()) as c:
        for path in ("/today", "/pending", "/tokens", "/mcp", "/t/wrong/today"):
            assert (await c.get(path)).status_code == 401, path      # never the app, never public
        for path in wellknown:                                       # the OAuth sign-in's documents: public, never the app
            r = await c.get(path)
            assert r.status_code == 200 and r.json() and INDEX not in r.text, path
        assert (await c.post("/mcp", json={})).status_code == 401
        assert (await c.post("/", content="hello")).status_code == 401
        owner = {"authorization": f"Bearer {OWNER_TOKEN}"}
        assert (await c.get("/today", headers=owner)).text == "Nothing open. Clear."
        assert (await c.get(f"/t/{OWNER_TOKEN}/today")).text == "Nothing open. Clear."
        for path in ("/mcp/x", "/.well-known/x"):                              # under an engine route: 404
            r = await c.get(path, headers=owner)
            assert r.status_code == 404 and INDEX not in r.text, path
        for path in ("/tokens/coder", "/secret-check", "/logout"):            # a route with another method
            assert (await c.get(path, headers=owner)).status_code == 405, path
        r = await c.post("/mcp/", headers=owner, json={})                     # the trailing slash: a redirect
        assert r.status_code == 307 and r.headers["location"].endswith("/mcp")
        r = await c.get("/today/", headers=owner)
        assert r.status_code == 307 and r.headers["location"].endswith("/today")


async def test_a_checkout_with_no_build_says_how_to_build_it(world, tmp_path, monkeypatch):
    monkeypatch.setattr(webui, "DIST", tmp_path / "nothing")
    async with _client(_app()) as c:
        r = await c.get("/ledger")
        assert r.status_code == 503 and webui.BUILD in r.text
        assert (await c.get("/today", headers={"authorization": f"Bearer {OWNER_TOKEN}"})).status_code == 200


async def test_the_real_build_serves_its_index_and_assets(tmp_path):
    """CI builds the UI before the tests; a local run with no build skips this."""
    if not (webui.DIST / "index.html").is_file():
        if os.environ.get("CI"):
            pytest.fail("CI must build the UI before the tests: npm --prefix ui ci && npm --prefix ui run build")
        pytest.skip("the UI is not built")
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    async with _client(_app()) as c:
        index = await c.get("/")
        assert index.status_code == 200 and '<div id="root"></div>' in index.text
        assert index.text.count("</head>") == 1                            # where a host's <meta> tags go
        assets = re.findall(r'(?:src|href)="(/assets/[^"]+)"', index.text)
        assert assets
        for path in assets:
            r = await c.get(path)
            assert r.status_code == 200 and "immutable" in r.headers["cache-control"], path


# ── a host's addresses (Ken Cloud) ────────────────────────────────────────────

async def test_a_hosts_addresses_reach_the_page_as_meta_tags(world, tmp_path):
    (tmp_path / "config.yaml").write_text(f"ui:\n  mcp_url: {MCP_URL}\n  account_url: {ACCOUNT_URL}\n")
    tags = f'<meta name="ken-mcp-url" content="{MCP_URL}"><meta name="ken-account-url" content="{ACCOUNT_URL}">'
    async with _client(_app()) as c:
        for path in ("/", "/ledger", "/login", "/index.html"):
            r = await c.get(path)
            assert r.status_code == 200 and r.text == INDEX.replace("</head>", f"{tags}</head>"), path
            assert r.headers["content-type"].startswith("text/html") and r.headers["cache-control"] == "no-cache"
            assert r.headers["x-frame-options"] == "DENY" and r.headers["x-content-type-options"] == "nosniff"
        assert (await c.get("/assets/index-abc123.js")).text == "console.log('ken')"   # the index only


async def test_an_unset_or_empty_address_leaves_the_index_as_built(world, tmp_path, capsys):
    for text in ("", "ui:\n", 'ui:\n  mcp_url: ""\n  account_url:\n'):
        (tmp_path / "config.yaml").write_text(text)
        async with _client(_app()) as c:
            assert (await c.get("/")).text == INDEX, text
    assert capsys.readouterr().err == ""


async def test_a_bad_address_is_ignored_with_a_warning_at_start(world, tmp_path, capsys):
    (tmp_path / "config.yaml").write_text(f"ui:\n  mcp_url: javascript:alert(1)\n  account_url: {ACCOUNT_URL}\n")
    app = _app()
    err = capsys.readouterr().err
    assert "ui.mcp_url is not an absolute http(s) URL" in err and "ui.account_url" not in err
    async with _client(app) as c:
        r = await c.get("/")
        assert "ken-mcp-url" not in r.text and f'<meta name="ken-account-url" content="{ACCOUNT_URL}">' in r.text


@pytest.mark.parametrize("bad", ["javascript:alert(1)", "/mcp", "api.kenninglabs.com/mcp", "ftp://host/s3cret",
                                 "https://", "https:///mcp", " https://a.example/mcp", "https://a.example/s3cret mcp",
                                 "https://a.example/\nmcp", 42, True, ["https://a.example/mcp"]])
def test_only_an_absolute_http_url_is_taken(bad, capsys):
    assert webui.hosted({"mcp_url": bad}) == ""
    err = capsys.readouterr().err
    assert "ui.mcp_url is not an absolute http(s) URL" in err and "s3cret" not in err   # the value is never logged


def test_an_address_is_html_escaped():
    url = 'https://a.example/mcp?q="><script>alert(1)</script>&b=1'
    assert webui.hosted({"mcp_url": url}) == ('<meta name="ken-mcp-url" content="https://a.example/mcp?q=&quot;&gt;'
                                              '&lt;script&gt;alert(1)&lt;/script&gt;&amp;b=1">')
    assert webui.hosted({"account_url": "http://127.0.0.1:9180/account"}) == \
        '<meta name="ken-account-url" content="http://127.0.0.1:9180/account">'
    assert webui.hosted({"bar_url": "https://app.example/api/bar"}) == \
        '<meta name="ken-bar-url" content="https://app.example/api/bar">'


# ── the login ─────────────────────────────────────────────────────────────────

async def test_the_owner_token_logs_in_with_a_strict_http_only_cookie(world):
    async with _client(_app()) as c:
        r = await c.post("/login", json={"token": OWNER_TOKEN})
        assert r.status_code == 200
        cookie = r.headers["set-cookie"]
        assert cookie.startswith(f"{mcp_server.SESSION_COOKIE}=")
        for part in ("HttpOnly", "SameSite=strict", "Path=/", f"Max-Age={7 * 86400}"):
            assert part in cookie, cookie
        assert "Secure" not in cookie                                       # plain HTTP on loopback
    async with _client(_app(), scheme="https") as c:
        assert "Secure" in (await c.post("/login", json={"token": OWNER_TOKEN})).headers["set-cookie"]
    async with _client(_app()) as c:                                        # TLS ends at a tunnel
        r = await c.post("/login", json={"token": OWNER_TOKEN}, headers={"x-forwarded-proto": "https"})
        assert "Secure" in r.headers["set-cookie"]


async def test_only_the_owner_token_logs_in(world):
    strong, _ = await principals.add("strong", list(principals.RIGHTS))   # every right is still not the owner
    async with _client(_app()) as c:
        for token in ("agent-secret", strong, "wrong", OWNER_TOKEN + "x"):
            r = await c.post("/login", json={"token": token})
            assert r.status_code == 401 and "set-cookie" not in r.headers, token
        for body in (b"not json", b"{}", json.dumps({"token": ["x"]}).encode()):
            assert (await c.post("/login", content=body)).status_code == 400


async def test_the_cookie_is_the_owner_only_with_the_ui_header(world):
    async with _client(_app()) as c:
        sid = await _login(c)
        r = await c.get("/pending", headers={**_session(sid), **UI})
        assert r.status_code == 200 and r.text == "No open questions."
        assert (await c.get("/tokens", headers={**_session(sid), **UI})).status_code == 200   # the owner's routes
        # no header: a page on another site could send the cookie, so it counts for nothing
        for method, path in (("GET", "/pending"), ("GET", "/tokens"), ("POST", "/mcp"), ("POST", "/")):
            r = await c.request(method, path, headers=_session(sid), content=b"{}")
            assert r.status_code == 401, (method, path)
        assert (await c.get("/pending", headers={**_session(sid), "x-ken-ui": "true"})).status_code == 401
        assert (await c.get("/pending", headers={**_session("forged"), **UI})).status_code == 401
        assert (await c.get("/pending", headers=UI)).status_code == 401


async def test_a_bad_bearer_beside_a_live_session_is_refused(world):
    async with _client(_app()) as c:
        sid = await _login(c)
        # a proxy that kept the session cookie must not turn a stranger's junk token into the owner
        for bad in ("Bearer junk", "Basic eA==", "junk"):
            r = await c.get("/pending", headers={**_session(sid), **UI, "authorization": bad})
            assert r.status_code == 401, bad
        ok = await c.get("/pending", headers={**_session(sid), **UI, "authorization": f"Bearer {OWNER_TOKEN}"})
        assert ok.status_code == 200


async def test_the_ui_calls_an_mcp_tool_with_its_session(world):
    app = _app()
    call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "pending", "arguments": {}}}
    async with _running(app), _client(app) as c:
        sid = await _login(c)
        r = await c.post("/mcp", json=call, headers={**_session(sid), **UI, "accept": "application/json, text/event-stream"})
        assert r.status_code == 200, r.text
        assert json.loads(r.json()["result"]["content"][0]["text"]) == []
        assert (await c.post("/mcp", json=call, headers=_session(sid))).status_code == 401


async def test_logout_ends_the_session_on_the_server(world):
    async with _client(_app()) as c:
        sid = await _login(c)
        r = await c.post("/logout", headers=_session(sid))
        assert r.status_code == 200 and "Max-Age=0" in r.headers["set-cookie"]
        assert (await c.get("/pending", headers={**_session(sid), **UI})).status_code == 401   # the old cookie is dead


async def test_a_session_ends_after_its_days(world):
    _, clock = world
    async with _client(_app()) as c:
        sid = await _login(c)
        clock[0] += mcp_server.SESSION_DAYS * 86_400_000 - 1
        assert (await c.get("/pending", headers={**_session(sid), **UI})).status_code == 200
        clock[0] += 1
        assert (await c.get("/pending", headers={**_session(sid), **UI})).status_code == 401


async def test_a_tokenless_loopback_engine_needs_no_login(world):
    async with _client(_app(None)) as c:
        assert (await c.get("/pending")).text == "No open questions."       # every caller is the owner, as before
        assert (await c.get("/")).text == INDEX


async def test_with_no_http_token_login_says_how_to_set_one(world):
    async def answers(c):
        r = await c.get("/login")
        assert r.status_code == 400 and r.text == mcp_server.NO_LOGIN
        r = await c.post("/login", json={"token": "anything"})
        assert r.status_code == 400 and r.json()["error"] == mcp_server.NO_LOGIN and "set-cookie" not in r.headers
    async with _client(_app(None)) as c:                                    # no token at all
        await answers(c)
    stored, _ = await principals.add("phone", list(principals.RIGHTS))      # only `ken token add` tokens:
    async with _client(_app(None)) as c:                                    # none of them is the owner's
        await answers(c)
        assert (await c.post("/login", json={"token": stored})).status_code == 400


async def test_a_tokenless_engine_answers_only_its_own_machine(world):
    async with _client(_app(None)) as c:
        for host in ("127.0.0.1:8765", "localhost:5173", "localhost", "[::1]:8765", "LOCALHOST:1"):
            r = await c.get("/pending", headers={"host": host})
            assert r.status_code == 200, host
        for host in ("evil.example", "evil.example:8765", "127.0.0.1.evil.example", "[::1].evil", "10.0.0.5:8765"):
            r = await c.get("/pending", headers={"host": host})           # DNS rebinding: refused
            assert r.status_code == 403 and "http.token" in r.text, host
        for path in ("/", "/pending"):
            r = await c.get(path, headers={"sec-fetch-site": "cross-site"})   # a page on another site
            assert r.status_code == 403, path
        r = await c.post("/", content=b"hello", headers={"sec-fetch-site": "cross-site"})
        assert r.status_code == 403
        assert (await c.get("/pending", headers={"sec-fetch-site": "same-origin"})).status_code == 200
    async with _client(_app(), host="ken.example.com") as c:                # a token: any Host, as before
        r = await c.get("/today", headers={"authorization": f"Bearer {OWNER_TOKEN}", "sec-fetch-site": "cross-site"})
        assert r.status_code == 200
