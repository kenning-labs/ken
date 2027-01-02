"""The HTTP front door's two limits: a body size cap for every caller, and a rate limit for each
principal other than the owner. Neither lets a refused request reach a route."""
import asyncio
import contextlib

import httpx
import pytest

from ken import db, mcp_server, principals

from . import agent_token, running

OWNER = {"authorization": "Bearer owner-secret"}
AGENT_A = {"authorization": "Bearer a-secret"}
AGENT_B = {"authorization": "Bearer b-secret"}
ACCEPT = {"accept": "application/json, text/event-stream"}
LIST = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}


async def _mcp(c, headers=None) -> int:
    """One cheap MCP call (tools/list): its HTTP status."""
    return (await c.post("/mcp", json=LIST, headers={**ACCEPT, **(headers or {})})).status_code


def _tell(size: int) -> bytes:
    """An MCP tell call of exactly `size` bytes."""
    call = lambda text: ('{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "tell", '
                         f'"arguments": {{"text": "{text}"}}}}}}').encode()
    return call("x" * (size - len(call(""))))


@pytest.fixture
async def world(tmp_path, monkeypatch):
    """A fresh store, a frozen rate clock (`clock[0]`, ms), and the writes that reached the engine."""
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await agent_token("a", "a-secret")
    await agent_token("b", "b-secret")
    clock, posted = [1_000_000], []
    monkeypatch.setattr(mcp_server, "real_ms", lambda: clock[0])

    async def answered(kind, text, **kw):
        posted.append(text)
        return {"text": "ok", "outcome": "ok", "cards": [], "result": []}
    monkeypatch.setattr(mcp_server, "_post", answered)
    return tmp_path, clock, posted


@contextlib.asynccontextmanager
async def _client(app):
    async def bounded(scope, receive, send):          # a request that hangs fails, never stalls the run
        await asyncio.wait_for(app(scope, receive, send), 5)
    async with running(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=bounded),
                                               base_url="http://127.0.0.1:8765") as c:
        yield c


def _app(tmp_path, config: str = ""):
    if config:
        (tmp_path / "config.yaml").write_text(config)
    return mcp_server.http_app("owner-secret")


async def test_a_body_over_the_cap_is_refused_with_or_without_a_content_length(world):
    tmp_path, _, posted = world
    cap = 256 * 1024                                                       # the default
    pulled = []

    async def chunks():
        for _ in range(100):
            pulled.append(1)
            yield b"x" * 64 * 1024

    async with _client(_app(tmp_path)) as c:
        r = await c.post("/mcp", headers={**OWNER, **ACCEPT}, content=_tell(cap + 1))
        assert r.status_code == 413 and str(cap) in r.text, r.text
        r = await c.post("/mcp", headers={**OWNER, "content-length": str(cap + 1)}, content=chunks())
        assert r.status_code == 413 and pulled == []                       # refused unread
        r = await c.post("/mcp", headers=OWNER, content=chunks())          # no Content-Length: chunked
        assert r.status_code == 413 and str(cap) in r.text, r.text
        assert len(pulled) < 10                                            # it stopped at the cap
        r = await c.post("/turns", headers=AGENT_A, content=b"{}" * cap)  # every route, every caller
        assert r.status_code == 413
        assert posted == []                                                # nothing reached a route
        r = await c.post("/mcp", headers={**OWNER, **ACCEPT, "content-type": "application/json"}, content=_tell(cap))
        assert r.status_code == 200 and len(posted) == 1                   # at the cap: served


async def test_a_client_that_leaves_mid_body_reaches_no_route(world):
    tmp_path, _, posted = world
    msgs = [{"type": "http.request", "body": b"half a mess", "more_body": True}, {"type": "http.disconnect"}]
    sent = []

    async def receive():
        return msgs.pop(0)

    async def send(message):
        sent.append(message)
    scope = {"type": "http", "method": "POST", "path": "/mcp", "raw_path": b"/mcp", "query_string": b"",
             "headers": [(b"authorization", b"Bearer owner-secret")]}
    await asyncio.wait_for(_app(tmp_path)(scope, receive, send), 5)
    assert sent == [] and posted == []


async def test_an_agent_is_limited_per_minute_and_passes_again_after_the_window(world):
    tmp_path, clock, _ = world
    async with _client(_app(tmp_path)) as c:
        for _ in range(60):                                                # the default: 60 a minute
            assert await _mcp(c, AGENT_A) == 200
        clock[0] += 20_500
        r = await c.post("/mcp", json=LIST, headers={**ACCEPT, **AGENT_A})
        assert r.status_code == 429 and r.headers["retry-after"] == "40"  # rounded up, never 0
        assert "60 HTTP requests a minute" in r.text
        clock[0] += 39_500                                                 # the window is over
        for _ in range(60):                                                # a whole new budget
            assert await _mcp(c, AGENT_A) == 200
            clock[0] += 500
        r = await c.post("/mcp", json=LIST, headers={**ACCEPT, **AGENT_A})
        assert r.status_code == 429 and r.headers["retry-after"] == "30"


async def test_the_owner_is_never_limited_and_two_agents_have_separate_budgets(world):
    tmp_path, _, _ = world
    async with _client(_app(tmp_path, "http:\n  rate_per_minute: 2\n")) as c:
        for _ in range(50):
            assert await _mcp(c, OWNER) == 200
        assert [await _mcp(c, AGENT_A) for _ in range(3)] == [200, 200, 429]
        assert [await _mcp(c, AGENT_B) for _ in range(3)] == [200, 200, 429]
        assert await _mcp(c) == 401                                        # no token: 401, not this limit
    for name in ("a", "b"):
        await principals.revoke(name)
    async with _client(mcp_server.http_app(None)) as c:                    # no token anywhere: the owner
        for _ in range(50):
            assert await _mcp(c) == 200


async def test_the_config_keys_set_the_limits(world):
    tmp_path, _, posted = world
    async with _client(_app(tmp_path, "http:\n  max_body_bytes: 200\n  rate_per_minute: 1\n")) as c:
        r = await c.post("/mcp", headers={**OWNER, **ACCEPT}, content=_tell(201))
        assert r.status_code == 413 and "200 bytes" in r.text
        r = await c.post("/mcp", headers={**OWNER, **ACCEPT, "content-type": "application/json"}, content=_tell(200))
        assert len(_tell(200)) == 200 and r.status_code == 200
        assert await _mcp(c, AGENT_A) == 200
        assert await _mcp(c, AGENT_A) == 429
    assert len(posted) == 1


@pytest.mark.parametrize("value", ["-1", "0", "1.9", "true", "''", "256KB", ""])
@pytest.mark.parametrize("key", ["max_body_bytes", "rate_per_minute"])
async def test_a_limit_that_is_not_a_whole_number_of_1_or_more_stops_the_server(world, key, value):
    tmp_path, _, _ = world
    with pytest.raises(SystemExit, match=f"http.{key}"):
        _app(tmp_path, f"http:\n  {key}: {value}\n")
