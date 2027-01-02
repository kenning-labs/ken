import asyncio
import contextlib
from unittest import mock


async def agent_token(name: str, token: str, rights=("read", "propose")) -> None:
    """A principal made as `ken token add` makes it, with a token the test picks (Ken keeps its sha256 only)."""
    from ken import principals
    with mock.patch.object(principals.secrets, "token_urlsafe", return_value=token):
        await principals.add(name, list(rights))


@contextlib.asynccontextmanager
async def running(app):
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
