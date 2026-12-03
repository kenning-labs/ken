"""Full-text search: one FTS5 index (db.SEARCHED) behind find and Ask's recall. Stems, ranks rare words
higher, puts the exact phrase first, takes any text as plain words, keeps each caller's rights, follows
every write through triggers, fills once from an older database, and a forget leaves no word of the
forgotten record in the index or in the file."""
import json
import logging
import sqlite3

import pytest

from ken import db, mcp_server, principals
from ken.contracts import Evidence, Provenance, StructuredEntry
from ken.memory import store
from ken.util import new_id, now_ms

CODER = principals.Principal("coder", frozenset({"read:tasks", "propose:tasks"}))
PEOPLE = principals.Principal("hr", frozenset({"read:people"}))
AGENT = principals.Principal("agents", principals.AGENT_RIGHTS)        # reads every kind


@pytest.fixture(autouse=True)
def _fresh_probe():
    db.fts5.cache_clear()
    yield
    db.fts5.cache_clear()


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()


async def _record(kind: str, content: str) -> None:
    await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject="", content=content,
                                                  evidence=[Evidence(ref="t", source="user")],
                                                  provenance=Provenance.USER_STATED, updated_at=now_ms()),
                                  change_note="t")


async def _task(text: str, **kw) -> str:
    return (await store.add_task(text, Provenance.USER_STATED, **kw))[0]


async def _turn(text: str, reply: str | None, status: str = "done") -> str:
    tid = new_id()
    async with db.get_db() as c:
        await c.execute("INSERT INTO chat_turns (id, thread, text, status, reply, at) VALUES (?,?,?,?,?,?)",
                        (tid, "chat", text, status, reply, now_ms()))
        await c.commit()
    return tid


async def _find(query: str, p=None) -> dict:
    if p is None:
        return json.loads(await mcp_server.find(query))
    srv = mcp_server.build_server()
    tok, ptok = mcp_server._CALLER.set(p.channel), mcp_server._PRINCIPAL.set(p)
    try:
        res = await srv.call_tool("find", {"query": query})
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)
    return json.loads(res.content[0].text)


def _texts(out: dict) -> list[str]:
    return [t["text"] for t in out["tasks"]]


async def test_any_form_of_a_word_finds_it(tmp_path):
    await _setup(tmp_path)
    await _task("Approve the kitchen budget")
    await _task("Write up the user studies")
    await _task("Fix the running tap")
    assert _texts(await _find("budgets")) == ["Approve the kitchen budget"]
    assert _texts(await _find("study")) == ["Write up the user studies"]      # the old light stem: 'studi'
    assert _texts(await _find("run")) == ["Fix the running tap"]
    assert _texts(await _find("kitch")) == ["Approve the kitchen budget"]    # a word it starts


async def test_a_rare_word_outranks_a_common_one(tmp_path):
    await _setup(tmp_path)
    await _task("prep the zeppelin model")                                    # the oldest: last by time
    for i in range(30):
        await _task(f"meeting notes {i}")
    assert _texts(await _find("meeting zeppelin"))[0] == "prep the zeppelin model"


async def test_the_exact_phrase_comes_first(tmp_path):
    await _setup(tmp_path)
    await _task("the long kitchen budget note that also holds many other words about tiles and paint")
    await _task("budget for the kitchen")
    assert _texts(await _find("kitchen budget"))[0].startswith("the long kitchen budget")


@pytest.mark.parametrize("query", ['"', "*", "-", "NEAR(", "budget\" OR \"x", "kitchen AND NOT budget",
                                   "-budget", "name:budget", "^budget", "budget*", "(budget", "o'brien",
                                   "NEAR(budget kitchen, 2)", "", "   ", "\x00budget"])
async def test_any_text_is_plain_words_never_query_syntax(tmp_path, query):
    await _setup(tmp_path)
    await _task("Approve the kitchen budget")
    await _task("call the plumber")
    out = await _find(query)
    assert "outcome" not in out and "error" not in out
    assert "call the plumber" not in _texts(out)                             # no query matches every row
    if "budget" in query:
        assert _texts(out) == ["Approve the kitchen budget"]


async def test_each_caller_finds_what_it_found_before(tmp_path, monkeypatch):
    await _setup(tmp_path)
    await _record("people.ruth", "Ruth: the designer on the launch")
    await _record("projects.launch", "the spring launch; budget 18k")
    await _record("preferences.hours", "no meetings before 10")
    tid = await _task("send Ruth the launch notes")
    from ken.consent import gate
    from ken.contracts import Proposal
    from ken.conversation import bus
    await gate.apply(Proposal(intent="event", content="met Ruth about the launch", at=now_ms() - 3_600_000,
                              provenance=Provenance.USER_STATED), conversation_id=bus.MAIN, author="kip")
    await _turn("what does Ruth do on the launch?", "Ruth designs the launch.")

    def shape(out: dict) -> dict:
        return {"beliefs": sorted(b["kind"] for b in out["beliefs"]), "tasks": sorted(t["id"] for t in out["tasks"]),
                "events": sorted(e["what"] for e in out["events"]), "asked": len(out.get("asked", []))}
    for p in (CODER, PEOPLE, AGENT):
        now = shape(await _find("launch Ruth", p))
        monkeypatch.setattr(db, "fts5", lambda: False)                       # today's word match
        before = shape(await _find("launch Ruth", p))
        monkeypatch.undo()
        assert now == before, p.id
    assert shape(await _find("launch Ruth", CODER))["tasks"] == [tid]
    assert shape(await _find("launch Ruth", PEOPLE))["beliefs"] == ["people.ruth"]
    assert shape(await _find("launch Ruth", AGENT))["asked"] == 0           # an agent never sees Ask
    owner = await _find("launch Ruth")
    assert owner["asked"] == [{"question": "what does Ruth do on the launch?", "answer": "Ruth designs the launch.",
                               "when": owner["asked"][0]["when"]}]
    assert "earlier Ask chats" in owner["note"]


async def test_the_index_follows_every_write(tmp_path):
    await _setup(tmp_path)
    tid = await _task("fix the zanzibar sink", project="projects.bathroom_redo")
    assert _texts(await _find("bathroom")) == ["fix the zanzibar sink"]      # the project's name counts
    async with db.get_db() as c:                                              # any write path: a raw UPDATE too
        await c.execute("UPDATE tasks SET text='fix the quokka sink', project=NULL WHERE id=?", (tid,))
        await c.commit()
    assert _texts(await _find("zanzibar")) == [] and _texts(await _find("bathroom")) == []
    assert _texts(await _find("quokka")) == ["fix the quokka sink"]
    await store.set_slot(tid, now_ms(), 30)                                   # a column the index does not hold
    assert _texts(await _find("quokka")) == ["fix the quokka sink"]
    await _record("facts.wifi", "the router sits in the attic")
    await _record("facts.wifi", "the router sits in the cellar")
    assert (await _find("attic"))["beliefs"] == [] and (await _find("cellar"))["beliefs"]
    await store.delete_structured("facts.wifi")
    assert (await _find("cellar"))["beliefs"] == []
    from ken.consent import gate
    from ken.contracts import Proposal
    from ken.conversation import bus
    await gate.apply(Proposal(intent="event", content="walked the alpacas", at=now_ms() - 60_000,
                              provenance=Provenance.USER_STATED), conversation_id=bus.MAIN, author="kip")
    assert [e["what"] for e in (await _find("alpaca"))["events"]] == ["walked the alpacas"]
    async with db.get_db() as c:
        await c.execute("DELETE FROM events")
        await c.commit()
    assert (await _find("alpaca"))["events"] == []
    turn = await _turn("is the gazebo ready?", None, status="working")
    assert "asked" not in await _find("gazebo")                              # a turn still working: not yet
    async with db.get_db() as c:
        await c.execute("UPDATE chat_turns SET status='done', reply='The gazebo opens in May.' WHERE id=?", (turn,))
        await c.commit()
    assert (await _find("may gazebo"))["asked"][0]["answer"] == "The gazebo opens in May."
    async with db.get_db() as c:
        await c.execute("INSERT INTO search (search, rank) VALUES ('integrity-check', 0)")
        n = (await (await c.execute("SELECT count(*) FROM search_rows")).fetchone())[0]
        rows = sum([(await (await c.execute(f"SELECT count(*) FROM {t}")).fetchone())[0] for t in db.SEARCHED])
    assert n == rows


async def test_a_forget_leaves_no_word_in_the_index_or_the_file(tmp_path):
    await _setup(tmp_path)
    for i in range(300):                                                      # an index with some segments
        await _task(f"routine task {i} about the budget")
    await _record("people.vorpal", "Vorpal hides the wabberquex vault code")
    assert (await _find("wabberquex"))["beliefs"]
    await store.delete_structured("people.vorpal")
    assert (await _find("wabberquex"))["beliefs"] == [] and (await _find("vault"))["beliefs"] == []
    async with db.get_db() as c:
        await c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    raw = b"".join(p.read_bytes() for p in tmp_path.glob("ken.db*"))
    assert b"budget" in raw                                                   # the scan reads the index
    assert b"berquex" not in raw


async def test_an_older_database_fills_the_index_once(tmp_path, monkeypatch):
    await _setup(tmp_path)
    async with db.get_db() as c:                                              # as before this version
        for t in db.SEARCHED:
            for op in ("add", "edit", "drop"):
                await c.execute(f"DROP TRIGGER search_{t}_{op}")
        await c.execute("DROP TABLE search")
        await c.execute("DROP TABLE search_rows")
        await c.execute("DELETE FROM kv WHERE key='search_filled'")
        await c.commit()
    await _task("book the ferry to Hvar")
    await _record("projects.hvar_trip", "two weeks on the island")
    from ken.consent import gate
    from ken.contracts import Proposal
    from ken.conversation import bus
    await gate.apply(Proposal(intent="event", content="paid the Hvar deposit", at=now_ms() - 60_000,
                              provenance=Provenance.USER_STATED), conversation_id=bus.MAIN, author="kip")
    await _turn("when is the Hvar trip?", "In July.")

    real = db._fill_search

    class Killed(BaseException):
        pass

    async def dies(conn):
        await real(conn)
        raise Killed                                                          # the process dies before the commit
    monkeypatch.setattr(db, "_fill_search", dies)
    with pytest.raises(Killed):
        await db.init_db()
    monkeypatch.undo()
    async with db.get_db() as c:
        names = {r[0] for r in await (await c.execute("SELECT name FROM sqlite_master")).fetchall()}
        assert "search" not in names and "search_rows" not in names
        assert not await (await c.execute("SELECT 1 FROM kv WHERE key='search_filled'")).fetchone()

    await db.init_db()
    out = await _find("hvar")
    assert (_texts(out), [b["kind"] for b in out["beliefs"]], [e["what"] for e in out["events"]], len(out["asked"])) == (
        ["book the ferry to Hvar"], ["projects.hvar_trip"], ["paid the Hvar deposit"], 1)
    await db.init_db()                                                        # again: it adds nothing
    async with db.get_db() as c:
        assert (await (await c.execute("SELECT count(*) FROM search_rows")).fetchone())[0] == 4
        assert (await (await c.execute("SELECT value FROM kv WHERE key='search_filled'")).fetchone())[0] == "4"
    assert await _find("hvar") == out


async def test_without_fts5_find_falls_back_and_writes_still_work(tmp_path, monkeypatch, caplog):
    await _setup(tmp_path)
    await _task("order the walnut desk")

    def no_fts5(*a, **kw):
        raise sqlite3.OperationalError("no such module: fts5")
    monkeypatch.setattr(sqlite3, "connect", no_fts5)
    db.fts5.cache_clear()                                                     # a new process
    with caplog.at_level(logging.ERROR, logger="ken.db"):
        assert db.fts5() is False and db.fts5() is False                     # probed once
    monkeypatch.undo()
    assert len(caplog.records) == 1 and "Full-text search is off" in caplog.records[0].getMessage()
    await db.init_db()                                                        # drops the triggers: no write fails
    async with db.get_db() as c:
        assert not (await (await c.execute("SELECT name FROM sqlite_master WHERE type='trigger' "
                                           "AND name LIKE 'search_%'")).fetchall())
    await _task("sand the walnut shelf")
    assert sorted(_texts(await _find("walnut"))) == ["order the walnut desk", "sand the walnut shelf"]

    db.fts5.cache_clear()                                                     # a start with FTS5 again
    await db.init_db()
    assert sorted(_texts(await _find("walnuts"))) == ["order the walnut desk", "sand the walnut shelf"]
