"""Observability counters — the data behind the CLI System dashboard."""
from ken import db
from ken.engine import Engine
from ken.memory import store


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()


async def _stats():
    async with db.get_db() as c:
        cur = await c.execute("SELECT name, count, last_at FROM stats")
        return {r["name"]: (r["count"], r["last_at"]) for r in await cur.fetchall()}


async def test_bump_counts_and_stamps(tmp_path):
    await _setup(tmp_path)
    await store.bump("run:X", 100)
    await store.bump("run:X", 200, by=2)
    assert (await _stats())["run:X"] == (3, 200)      # summed, last time kept


async def test_tick_writes_a_heartbeat(tmp_path):
    await _setup(tmp_path)
    await Engine().tick()
    s = await _stats()
    assert s["tick"][0] == 1 and s["tick"][1] is not None
