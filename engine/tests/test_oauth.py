"""OAuth sign-in for /mcp (oauth.py): the consent page names the agent and its rights, and the token acts as that
agent. The owner check (owner_here), the nonce and the redirect checks refuse everyone else."""
import asyncio
import base64
import contextlib
import hashlib
import html
import json
import re
import secrets
from urllib.parse import parse_qs, urlencode, urlparse

import httpx
import pytest

from ken import ask, db, mcp_server, oauth, principals
from ken.engine import Engine

from .test_ask import FakeLLM
from .test_web_ui import _running

PORT = 47391                                   # ASGI only: nothing listens on it
BASE = f"http://127.0.0.1:{PORT}"
OWNER_TOKEN = "owner-" + "x" * 32
OWNER = {"authorization": f"Bearer {OWNER_TOKEN}"}
SAME = {"sec-fetch-site": "same-origin"}
CALLBACK = "http://localhost:33418/callback"
ACCEPT = {"accept": "application/json, text/event-stream"}


@pytest.fixture
async def app(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    (tmp_path / "config.yaml").write_text(f"http:\n  token: {OWNER_TOKEN}\n  port: {PORT}\n")
    a = mcp_server.http_app(OWNER_TOKEN)
    async with _running(a):
        yield a


def _client(app, peer="127.0.0.1", base=BASE):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=(peer, 50123)), base_url=base)


async def _register(c, name="Claude Code (ken)", redirect=CALLBACK) -> str:
    r = await c.post("/register", json={"redirect_uris": [redirect], "client_name": name, "grant_types":
                                        ["authorization_code", "refresh_token"], "token_endpoint_auth_method": "none"})
    assert r.status_code == 201, r.text
    return r.json()["client_id"]


def _pkce() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    return verifier, base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()


async def _authorize(c, cid, agent="", redirect="http://localhost:5555/callback", challenge="x" * 43):
    """GET /authorize -> the request id of the consent page (the loopback port may differ from the registered one)."""
    resource = f"{BASE}/mcp" + (f"?agent={agent}" if agent else "")
    r = await c.get("/authorize?" + urlencode({"response_type": "code", "client_id": cid, "redirect_uri": redirect,
                                                "code_challenge": challenge, "code_challenge_method": "S256",
                                                "state": "st8", "resource": resource, "scope": "ken"}))
    assert r.status_code == 302, r.text
    to = urlparse(r.headers["location"])
    assert f"{to.scheme}://{to.netloc}{to.path}" == f"{BASE}/connect"
    return parse_qs(to.query)["request"][0]


def _form(page: str) -> dict:
    """What the consent page shows: its hidden fields, the checked choice, the new agent's name, every choice."""
    field = lambda n: html.unescape(re.search(rf'name="{n}" value="([^"]*)"', page).group(1))
    checked = re.search(r'name="as" value="([^"]*)" checked', page)
    name = re.search(r'name="name"[^>]*value="([^"]*)"', page)
    return {"request": field("request"), "nonce": field("nonce"), "as": html.unescape(checked.group(1)) if checked else "",
            "name": html.unescape(name.group(1)) if name else "",
            "choices": [html.unescape(v) for v in re.findall(r'name="as" value="([^"]*)"', page)]}


async def _allow(c, rid, headers=None, **pick) -> httpx.Response:
    shown = _form((await c.get(f"/connect?request={rid}", headers=headers or {})).text)
    body = {"request": rid, "nonce": shown["nonce"], "as": shown["as"], "name": shown["name"], "rights": "read-propose",
            "do": "allow", **pick}
    return await c.post("/connect", data=body, headers={**SAME, **(headers or {})})


def _code(done: httpx.Response) -> str:
    """The code on the 'One more step' page (a loopback app), from the address to return to."""
    assert done.status_code == 200, done.text
    to = html.unescape(re.search(r'<a class="go" href="([^"]+)"', done.text).group(1))
    q = parse_qs(urlparse(to).query)
    assert q["state"] == ["st8"] and q["iss"] == [BASE + "/"]
    return q["code"][0]


async def _sign_in(c, agent="", **pick) -> dict:
    """The whole flow: register, authorize, Allow, code -> tokens."""
    cid = await _register(c)
    verifier, challenge = _pkce()
    rid = await _authorize(c, cid, agent, challenge=challenge)
    code = _code(await _allow(c, rid, **pick))
    r = await c.post("/token", data={"grant_type": "authorization_code", "code": code, "client_id": cid,
                                     "redirect_uri": "http://localhost:5555/callback", "code_verifier": verifier})
    assert r.status_code == 200, r.text
    return {**r.json(), "client_id": cid}


async def _tool(c, token, name, **args) -> tuple[int, dict | str]:
    call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
    r = await c.post("/mcp", json=call, headers={"authorization": f"Bearer {token}", **ACCEPT})
    return r.status_code, json.loads(r.json()["result"]["content"][0]["text"]) if r.status_code == 200 else r.text


@contextlib.asynccontextmanager
async def _engine():
    """An engine that applies what the calls post, as `ken run` does."""
    eng, done = Engine(), asyncio.Event()

    async def pump():
        while not done.is_set():
            await eng.pump_inbox()
            await asyncio.sleep(0.02)
    task = asyncio.create_task(pump())
    try:
        yield
    finally:
        done.set()
        await task


async def test_the_metadata_and_the_401_point_to_the_sign_in(app):
    async with _client(app) as c:
        r = await c.post("/mcp?agent=hq", json={}, headers=ACCEPT)
        assert r.status_code == 401
        assert r.headers["www-authenticate"] == (f'Bearer resource_metadata="{BASE}/.well-known/oauth-protected-resource'
                                                 f'/mcp?agent=hq", scope="ken"')
        bad = await c.post("/mcp", json={}, headers={"authorization": "Bearer nope", **ACCEPT})
        assert 'error="invalid_token"' in bad.headers["www-authenticate"] and "?agent" not in bad.headers["www-authenticate"]
        assert "www-authenticate" not in (await c.get("/today")).headers        # only /mcp starts a sign-in
        prm = (await c.get("/.well-known/oauth-protected-resource/mcp?agent=hq")).json()
        assert prm["resource"] == f"{BASE}/mcp?agent=hq" and prm["authorization_servers"] == [BASE + "/"]
        assert (await c.get("/.well-known/oauth-protected-resource/mcp")).json()["resource"] == f"{BASE}/mcp"
        meta = (await c.get("/.well-known/oauth-authorization-server")).json()
        assert meta["issuer"] == BASE + "/" and meta["authorization_endpoint"] == BASE + "/authorize"
        assert meta["registration_endpoint"] == BASE + "/register" and meta["code_challenge_methods_supported"] == ["S256"]
        assert meta["authorization_response_iss_parameter_supported"] is True


async def test_registration_allows_loopback_and_the_known_callbacks_only(app):
    async with _client(app) as c:
        for ok in (CALLBACK, "http://127.0.0.1:9/cb", "https://claude.ai/api/mcp/auth_callback",
                   "https://claude.com/api/mcp/auth_callback", "https://chatgpt.com/connector_platform_oauth_redirect",
                   "https://chatgpt.com/connector/oauth/abc"):
            await _register(c, redirect=ok)
        for bad in ("https://evil.example/cb", "https://claude.ai/other", "http://claude.ai/api/mcp/auth_callback",
                    "https://chatgpt.com/connector/oauth/", "http://localhost:5/cb#frag", "https://claude.ai.evil.example/api/mcp/auth_callback"):
            r = await c.post("/register", json={"redirect_uris": [bad], "client_name": "x"})
            assert r.status_code == 400 and r.json()["error"] == "invalid_redirect_uri", bad


async def test_the_consent_page_offers_a_new_agent_first_and_you_last(app):
    async with _client(app) as c:
        cid = await _register(c)
        shown = _form((await c.get(f"/connect?request={await _authorize(c, cid, 'hq')}")).text)
        assert (shown["as"], shown["name"]) == ("new", "hq") and shown["choices"] == ["new", "owner"]
        shown = _form((await c.get(f"/connect?request={await _authorize(c, cid)}")).text)
        assert (shown["as"], shown["name"]) == ("new", "claude-code")           # from the app's name
        await principals.add("hq", ["read", "propose"], "Claude Code")
        await principals.add("old", ["read"])
        await principals.revoke("old")
        shown = _form((await c.get(f"/connect?request={await _authorize(c, cid, 'hq')}")).text)
        assert shown["as"] == "agent:hq" and shown["choices"] == ["new", "agent:hq", "owner"]   # a live name: that agent
        shown = _form((await c.get(f"/connect?request={await _authorize(c, cid, 'old')}")).text)
        assert (shown["as"], shown["name"]) == ("new", "")                     # a revoked name is never filled in
        await principals.set_paused("hq", True)
        page = (await c.get(f"/connect?request={await _authorize(c, cid, 'hq')}")).text
        assert _form(page)["as"] == "" and "hq is paused" in page and 'value="agent:hq" disabled' in page
        assert (await c.get("/connect?request=nope")).status_code == 404


async def test_a_new_agent_acts_as_itself_with_read_and_propose(app):
    async with _client(app) as c:
        tok = await _sign_in(c, "hq")
        assert tok["token_type"].lower() == "bearer" and tok["expires_in"] == 3600 and tok["refresh_token"]
        (hq,) = await principals.listing()
        assert (hq["id"], hq["rights"], hq["platform"], len(hq["tokens"])) == ("hq", ["propose", "read"], "Claude Code (ken)", 1)
        async with _engine():
            code, out = await _tool(c, tok["access_token"], "add_task", text="write the launch notes")
        assert code == 200 and out["outcome"] == "pending" and out["cards"]       # a write by an agent is its card
        async with db.get_db() as conn:
            row = await (await conn.execute("SELECT principal, channel FROM inbox ORDER BY rowid DESC LIMIT 1")).fetchone()
        assert (row["principal"], row["channel"]) == ("hq", "mcp:agent:hq")       # the agent, not the owner
        assert (await _tool(c, tok["access_token"], "reads"))[1]["outcome"] == "forbidden"    # no owner right
        (hq,) = await principals.listing()
        assert hq["tokens"][0]["last_used_at"]                                  # its page shows it connected
        async with db.get_db() as conn:
            rows = [dict(r) for r in await (await conn.execute("SELECT * FROM oauth_tokens")).fetchall()]
        assert tok["access_token"] not in json.dumps(rows) and tok["refresh_token"] not in json.dumps(rows)
        assert {r["principal"] for r in rows} == {"hq"}


async def test_an_existing_agent_gets_one_more_token_with_its_own_rights(app):
    await principals.add("writer", ["read:tasks", "propose:tasks"])
    async with _client(app) as c:
        tok = await _sign_in(c, "writer")
        (w,) = await principals.listing()
        assert w["rights"] == ["propose:tasks", "read:tasks"] and len(w["tokens"]) == 2
        assert (await _tool(c, tok["access_token"], "events"))[1]["outcome"] == "forbidden"   # its rights, not more
        code, out = await _tool(c, tok["access_token"], "tasks")
        assert code == 200 and "tasks" in out


async def test_you_acts_as_the_owner(app):
    async with _client(app) as c:
        tok = await _sign_in(c, "hq", **{"as": "owner"})
        assert await principals.listing() == []                                 # no agent was made
        code, out = await _tool(c, tok["access_token"], "reads")
        assert code == 200 and "forbidden" not in json.dumps(out)
        me = {"authorization": f"Bearer {tok['access_token']}"}
        assert (await c.get("/tokens", headers=me)).status_code == 401          # /mcp only: no owner route
        assert (await c.get("/today", headers=me)).status_code == 401
        assert (await c.get("/connect?request=x", headers=me)).status_code == 404   # loopback here, not the token


async def test_a_grant_as_you_may_use_ask_and_no_other_grant_may(app, monkeypatch):
    """The terminal app on another machine signs in as You and chats through Ask (/turns). An agent's grant, a grant
    that was signed out and a grant as You under an old http.token are refused there."""
    monkeypatch.setattr(ask, "_llm", lambda: FakeLLM("Nothing is late."))
    monkeypatch.setattr(ask, "_decisions", lambda: None)
    async with _client(app) as c:
        you = await _sign_in(c, **{"as": "owner"})
        me = {"authorization": f"Bearer {you['access_token']}"}
        assert (await c.get("/threads", headers=me)).json() == {"threads": []}
        r = await c.post("/turns", json={"text": "what is late?"}, headers=me)
        assert r.status_code == 202, r.text
        for _ in range(300):
            if (t := (await c.get(f"/turns/{r.json()['turn_id']}", headers=me)).json())["status"] != "working":
                break
            await asyncio.sleep(0.02)
        assert (t["status"], t["lead"]) == ("done", "Nothing is late.")
        agent = {"authorization": f"Bearer {(await _sign_in(c, 'hq'))['access_token']}"}
        assert (await c.get("/threads", headers=agent)).status_code == 403
        assert (await c.post("/turns", json={"text": "hi"}, headers=agent)).status_code == 403
        assert (await c.get("/tokens", headers=me)).status_code == 401          # Ask only: no other owner route
    other = mcp_server.http_app("another-" + "y" * 32)                          # http.token changed
    async with _running(other), _client(other) as c:
        assert (await c.get("/threads", headers=me)).status_code == 401
    async with _client(app) as c:
        assert (await c.post("/revoke", data={"token": you["refresh_token"]})).status_code == 200
        assert (await c.get("/threads", headers=me)).status_code == 401         # signed out


async def test_an_app_signed_in_as_you_is_not_the_ken_app(app, monkeypatch):
    seen = []
    real = mcp_server.pending_cards

    async def spy(*a, **k):
        seen.append(mcp_server._APP.get())
        return await real(*a, **k)
    monkeypatch.setattr(mcp_server, "pending_cards", spy)
    async with _client(app) as c:
        tok = await _sign_in(c, **{"as": "owner"})
        call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "pending", "arguments": {}}}
        for bearer in (tok["access_token"], OWNER_TOKEN):
            r = await c.post("/mcp", json=call, headers={"authorization": f"Bearer {bearer}", "x-ken-ui": "1", **ACCEPT})
            assert r.status_code == 200
    assert seen == [False, True]                                                # only the owner's own token


async def test_refresh_rotates_and_the_old_refresh_token_fails(app):
    async with _client(app) as c:
        tok = await _sign_in(c, "hq")
        form = {"grant_type": "refresh_token", "refresh_token": tok["refresh_token"], "client_id": tok["client_id"]}
        r = await c.post("/token", data=form)
        assert r.status_code == 200, r.text
        new = r.json()
        assert new["refresh_token"] != tok["refresh_token"] and new["access_token"] != tok["access_token"]
        again = await c.post("/token", data=form)
        assert again.status_code == 400 and again.json()["error"] == "invalid_grant"
        assert (await _tool(c, new["access_token"], "tasks"))[0] == 200
        assert len((await principals.listing())[0]["tokens"]) == 1               # a refresh makes no new token row


async def test_ken_token_revoke_and_pause_end_the_grant(app):
    async with _client(app) as c:
        tok = await _sign_in(c, "hq")
        await principals.set_paused("hq", True)
        code, text = await _tool(c, tok["access_token"], "tasks")
        assert code == 403 and "paused" in text
        await principals.set_paused("hq", False)
        assert (await _tool(c, tok["access_token"], "tasks"))[0] == 200
        assert await principals.revoke("hq")                                    # `ken token revoke hq`
        code, _ = await _tool(c, tok["access_token"], "tasks")
        assert code == 401
        r = await c.post("/token", data={"grant_type": "refresh_token", "refresh_token": tok["refresh_token"],
                                         "client_id": tok["client_id"]})
        assert r.status_code == 400                                             # and the refresh token with it


async def test_a_sign_out_ends_the_grant_and_its_token_row(app):
    async with _client(app) as c:
        tok = await _sign_in(c, "hq")
        assert (await c.post("/revoke", data={"token": tok["refresh_token"]})).status_code == 200
        assert (await _tool(c, tok["access_token"], "tasks"))[0] == 401
        (hq,) = await principals.listing()
        assert not hq["revoked"] and [t["revoked"] for t in hq["tokens"]] == [True]   # the agent stays
        assert (await c.post("/revoke", data={"token": "unknown"})).status_code == 200


async def test_a_new_owner_token_ends_the_grants_as_you(app, tmp_path):
    async with _client(app) as c:
        tok = await _sign_in(c, **{"as": "owner"})
    other = mcp_server.http_app("another-" + "y" * 32)                          # http.token changed
    async with _running(other), _client(other) as c:
        assert (await _tool(c, tok["access_token"], "tasks"))[0] == 401


async def test_only_the_owner_may_answer(app):
    async with _client(app) as c:
        rid = await _authorize(c, await _register(c))
        page = (await c.get(f"/connect?request={rid}")).text
        nonce = _form(page)["nonce"]
    async with _client(app, peer="100.64.0.7") as far:                          # another computer
        assert (await far.get(f"/connect?request={rid}")).status_code == 403
        r = await far.post("/connect", data={"request": rid, "nonce": nonce, "as": "owner", "do": "allow"}, headers=SAME)
        assert r.status_code == 403
        assert (await far.get(f"/connect?request={rid}", headers=OWNER)).status_code == 200   # with the owner's token: yes
    for host in ("evil.example", f"evil.example:{PORT}", "127.0.0.1:1234", "127.0.0.1"):   # a DNS-rebinding page
        async with _client(app, base=f"http://{host}") as c:
            assert (await c.get(f"/connect?request={rid}")).status_code == 403, host
    async with _client(app, base=f"http://localhost:{PORT}") as c:
        assert (await c.get(f"/connect?request={rid}")).status_code == 200
    async with _client(app) as c:
        for site in ("cross-site", "same-site"):
            r = await c.post("/connect", data={"request": rid, "nonce": nonce, "as": "owner", "do": "allow"},
                             headers={"sec-fetch-site": site})
            assert r.status_code == 403, site
        r = await c.post("/connect", data={"request": rid, "nonce": "wrong", "as": "owner", "do": "allow"}, headers=SAME)
        assert r.status_code == 403
        r = await c.post("/connect", data={"request": rid, "nonce": nonce, "as": "owner", "do": "allow"}, headers=SAME)
        assert r.status_code == 200 and "One more step" in r.text               # the request waited for the owner
        r = await c.post("/connect", data={"request": rid, "nonce": nonce, "as": "owner", "do": "allow"}, headers=SAME)
        assert r.status_code == 404                                             # once


async def test_a_path_with_a_control_character_reaches_no_route(app):
    async with _client(app) as c:
        rid = await _authorize(c, await _register(c))
        for path in ("/connect%0A", "/connect%00", "/connect%09", "/mcp%0A", "/t/x%7F/connect"):   # /connect\n matched /connect
            r = await c.get(f"{path}?request={rid}", headers=OWNER)
            assert r.status_code == 400, path
        assert (await c.get(f"/connect?request={rid}")).status_code == 200                # the page still waits


async def test_cancel_a_bad_name_and_a_taken_name(app):
    await principals.add("hq", ["read"])
    async with _client(app) as c:
        cid = await _register(c)
        rid = await _authorize(c, cid)
        r = await _allow(c, rid, **{"as": "new", "name": "Bad Name"})
        assert r.status_code == 400 and "a-z, 0-9" in r.text
        r = await _allow(c, rid, **{"as": "new", "name": "hq"})
        assert r.status_code == 400 and "in use" in r.text and (await principals.listing())[0]["rights"] == ["read"]
        r = await _allow(c, rid, **{"as": "new", "name": "ok", "rights": "decide"})
        assert r.status_code == 400                                             # only the three choices
        shown = _form((await c.get(f"/connect?request={rid}")).text)
        r = await c.post("/connect", data={"request": rid, "nonce": shown["nonce"], "do": "cancel"}, headers=SAME)
        assert r.status_code == 303
        q = parse_qs(urlparse(r.headers["location"]).query)
        assert q["error"] == ["access_denied"] and q["state"] == ["st8"]
        assert [p["id"] for p in await principals.listing()] == ["hq"]


async def test_a_cloud_app_goes_back_by_redirect(app):
    async with _client(app) as c:
        cid = await _register(c, "Claude", "https://claude.ai/api/mcp/auth_callback")
        rid = await _authorize(c, cid, "notes", redirect="https://claude.ai/api/mcp/auth_callback")
        page = (await c.get(f"/connect?request={rid}")).text
        assert "Claude wants to connect" in page
        r = await _allow(c, rid)
        assert r.status_code == 303 and r.headers["location"].startswith("https://claude.ai/api/mcp/auth_callback?code=")


async def test_bad_requests_to_authorize_are_refused(app):
    async with _client(app) as c:
        cid = await _register(c)
        q = {"response_type": "code", "client_id": cid, "code_challenge": "x" * 43, "code_challenge_method": "S256"}
        r = await c.get("/authorize?" + urlencode({**q, "redirect_uri": "https://evil.example/cb"}))
        assert r.status_code == 400 and "location" not in r.headers                # never sent to a foreign address
        r = await c.get("/authorize?" + urlencode({**q, "redirect_uri": CALLBACK, "resource": "https://other.example/mcp"}))
        assert r.status_code == 302 and "error=invalid_target" in r.headers["location"]
        r = await c.get("/authorize?" + urlencode({**q, "redirect_uri": CALLBACK, "resource": f"{BASE}/mcp?agent=Bad"}))
        assert "error=invalid_target" in r.headers["location"]


async def test_the_old_tokens_still_work(app):
    made, _ = await principals.add("coder", ["read"])
    async with _client(app) as c:
        assert (await _tool(c, OWNER_TOKEN, "reads"))[0] == 200                  # http.token
        assert (await _tool(c, made, "tasks"))[0] == 200                          # ken token add
        assert (await _tool(c, made, "reads"))[1]["outcome"] == "forbidden"


async def test_a_tokenless_engine_signs_no_app_in(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    (tmp_path / "config.yaml").write_text(f"http:\n  port: {PORT}\n")
    a = mcp_server.http_app(None)
    async with _client(a) as c:
        cid = await _register(c)
        r = await c.get("/authorize?" + urlencode({"response_type": "code", "client_id": cid, "redirect_uri": CALLBACK,
                                                    "code_challenge": "x" * 43, "code_challenge_method": "S256"}))
        assert r.status_code == 302 and "error=invalid_request" in r.headers["location"]
    assert await principals.listing() == []


def test_http_url_is_one_origin(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    for bad in ("ftp://x", "http://127.0.0.1:1/ken", "127.0.0.1:1", "http://a.example"):   # the last: not https
        (tmp_path / "config.yaml").write_text(f"http:\n  url: '{bad}'\n")
        with pytest.raises(SystemExit):
            mcp_server.http_app("t" * 32)
    (tmp_path / "config.yaml").write_text("http:\n  url: https://ken.tail1.ts.net/\n")
    mcp_server.http_app("t" * 32)
    assert oauth.name_of("Claude Code (ken)") == "claude-code" and oauth.name_of("(x)") == ""


async def test_the_sdk_client_signs_in_end_to_end(tmp_path):
    """The MCP library's own client OAuth (BrowserAuth) against a real server on a free port: discovery, registration,
    PKCE, the consent page (driven as a browser would), the code at its loopback listener, then a tool call."""
    oauth_client = pytest.importorskip("mcp.client.oauth")
    import socket

    import httpx2
    import uvicorn
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    (tmp_path / "config.yaml").write_text(f"http:\n  token: {OWNER_TOKEN}\n  port: {port}\n")
    server = uvicorn.Server(uvicorn.Config(mcp_server.http_app(OWNER_TOKEN), host="127.0.0.1", port=port,
                                           log_level="warning"))
    serving = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.02)
    seen = {}

    async def browser(start: str) -> None:        # the owner's browser: the consent page, Allow, back to the app
        async with httpx.AsyncClient(follow_redirects=True) as b:
            page = await b.get(start)
            shown = seen["form"] = _form(page.text)
            done = await b.post(f"http://127.0.0.1:{port}/connect", headers=SAME,
                                data={"request": shown["request"], "nonce": shown["nonce"], "as": shown["as"],
                                      "name": shown["name"], "rights": "read-propose", "do": "allow"})
            to = html.unescape(re.search(r'<a class="go" href="([^"]+)"', done.text).group(1))
            await b.get(to)
    try:
        auth = oauth_client.BrowserAuth("Claude Code (ken)", open_url=browser)
        async with httpx2.AsyncClient(auth=auth) as http, \
                streamable_http_client(f"http://127.0.0.1:{port}/mcp?agent=hq", http_client=http) as streams, \
                ClientSession(streams[0], streams[1]) as session:
            await session.initialize()
            res = await session.call_tool("reads", {})
        assert (seen["form"]["as"], seen["form"]["name"]) == ("new", "hq")
        assert json.loads(res.content[0].text)["outcome"] == "forbidden"      # it is the agent hq, not the owner
        (hq,) = await principals.listing()
        assert (hq["id"], hq["rights"]) == ("hq", ["propose", "read"]) and hq["tokens"][0]["last_used_at"]
    finally:
        server.should_exit = True
        await serving
