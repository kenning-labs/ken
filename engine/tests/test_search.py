"""Full-text search: one FTS5 index (db.SEARCHED) behind find and Ask's recall. Stems, ranks rare words
higher, puts the exact phrase first, takes any text as plain words, keeps each caller's rights, follows
every write through triggers, fills once from an older database, and a forget leaves no word of the
forgotten record in the index or in the file."""
import asyncio
import json
import logging
import sqlite3

import pytest

from ken import db, mcp_server, principals
from ken.contracts import Action, ActionKind, Evidence, Provenance, StructuredEntry
from ken.conversation import bus
from ken.engine import Engine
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


async def _turn(text: str, reply: str | None, status: str = "done", at: int | None = None, data=None,
                sources=None, type: str | None = None) -> str:
    tid = new_id()
    async with db.get_db() as c:
        await c.execute("INSERT INTO chat_turns (id, thread, text, status, reply, at, data, sources, type) "
                        "VALUES (?,?,?,?,?,?,?,?,?)", (tid, "chat", text, status, reply, at or now_ms(),
                                                       data and json.dumps(data), sources and json.dumps(sources), type))
        await c.commit()
    return tid


async def _find(query: str, p=principals.OWNER, **args) -> dict:
    """find as a request from `p` (default: the owner's token); None = a call from Ken's own code."""
    if p is None:
        return json.loads(await mcp_server.find(query))
    srv = mcp_server.build_server()
    tok, ptok = mcp_server._CALLER.set(p.channel), mcp_server._PRINCIPAL.set(p)
    try:
        res = await srv.call_tool("find", {"query": query, **args})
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
                              provenance=Provenance.USER_STATED), conversation_id=bus.MAIN, author="ken")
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
                              provenance=Provenance.USER_STATED), conversation_id=bus.MAIN, author="ken")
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
    other = sqlite3.connect(tmp_path / "ken.db")      # the other process (engine or ken-mcp): -wal stays
    other.execute("SELECT count(*) FROM kv").fetchone()
    for i in range(300):                                                      # an index with some segments
        await _task(f"routine task {i} about the budget")
    await _record("people.vorpal", "Vorpal hides the wabberquex vault code")
    assert (await _find("wabberquex"))["beliefs"]
    await store.delete_structured("people.vorpal")
    assert (await _find("wabberquex"))["beliefs"] == [] and (await _find("vault"))["beliefs"] == []
    raw = b"".join(p.read_bytes() for p in tmp_path.glob("ken.db*"))          # the file, -wal and -shm, as they are
    other.close()
    assert b"budget" in raw                                                   # the scan reads the index
    assert b"berquex" not in raw


async def test_a_forget_leaves_no_word_in_the_inbox_the_outbox_or_ask(tmp_path):
    """The inbox and the outbox keep each write, card, answer and reply as it came, and Ask its turns. After a
    forget, no word of the record is left in them: not in the file, not in -wal. Every row stays, and the rows
    of other records keep their text."""
    from .test_changes_table import CODER, OWNER, _send, _yes

    class Reader:                                 # the reconciler's model on a tell: saves the person, says it back
        async def complete(self, system, messages, *, tools=None):
            await {t.name: t for t in tools}["remember_person"].fn(name="Vorpal Quist", note="keeps the wabberquex keys")
            return "Saved: Vorpal keeps the wabberquex keys."

    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    other = sqlite3.connect(tmp_path / "ken.db")      # the other process (engine or ken-mcp): -wal stays
    other.execute("SELECT count(*) FROM kv").fetchone()
    eng = Engine()
    eng.llm = Reader()
    await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.MESSAGE, channel=OWNER[1],
                                   text="he keeps the wabberquex keys", at=now_ms(), principal=OWNER[0]))
    await eng.pump_inbox()                                                    # no name: found by its evidence
    await _yes()
    await _send(CODER, "remember", kind="person", name="Vorpal Quist", note="lost the wabberquex keys")
    for c in await mcp_server.pending_cards():                                # a No: it never changed the record
        await _send(OWNER, token=f"reject:{c['card_id']}")
    await _send(CODER, "hydrate", items=[{"kind": "person", "name": "vorpal quist", "note": "moved"}])
    await _yes(edited="moved the wabberquex keys")                            # the answer holds the words
    await _send(OWNER, "remember", kind="fact", name="budget", note="The office budget is 4000.")
    await _yes()
    said = await _turn("what does Vorpal Quist keep?", "The wabberquex keys.")
    shown = await _turn("where are the keys?", "In the box.", data={"kind": "person", "name": "vorpal quist"})
    part = await _turn("did Vorpal call?", "Not yet.")                      # a part of the name: another Vorpal?
    kept = await _turn("what is the office budget?", "4000.")
    async with db.get_db() as c:
        n = [(await (await c.execute(f"SELECT count(*) FROM {t}")).fetchone())[0] for t in ("inbox", "outbox")]
    await _send(OWNER, "forget", kind="person", name="Vorpal Quist")
    await _yes()
    raw = b"".join(p.read_bytes() for p in tmp_path.glob("ken.db*"))
    other.close()
    assert b"office budget is 4000" in raw and b"wabberquex" not in raw
    async with db.get_db() as c:
        turns = dict(await (await c.execute("SELECT id, text FROM chat_turns")).fetchall())
        m = [(await (await c.execute(f"SELECT count(*) FROM {t}")).fetchone())[0] for t in ("inbox", "outbox")]
    assert turns == {said: "[forgotten]", shown: "[forgotten]", part: "did Vorpal call?", kept: "what is the office budget?"}
    assert m[0] == n[0] + 2 and m[1] > n[1]                                   # no row went: the forget added 2


async def test_a_forget_blanks_the_writes_sent_before_it_not_after(tmp_path):
    """The pump runs the inbox in order: a write sent before the forget ran before it, so the forget wins and
    blanks it, even in the same batch (not handled yet). A write sent after the forget runs as sent."""
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    await _record("preferences.tone", "short lines")
    for who, args in (("coder", {"tool": "remember", "args": {"kind": "preference", "name": "tone",
                                                             "note": "short wabberquex lines"}}),   # a card, no change
                      ("owner", {"tool": "forget", "args": {"kind": "preference", "name": "tone"}}),
                      ("owner", {"tool": "remember", "args": {"kind": "preference", "name": "tone", "note": "long lines"}})):
        await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL,
                                       channel="mcp:agent:coder" if who == "coder" else "mcp:user", text=json.dumps(args),
                                       at=now_ms(), principal=who))
    await Engine().pump_inbox()                                               # one batch
    async with db.get_db() as c:
        texts = [r[0] for r in await (await c.execute("SELECT text FROM inbox ORDER BY seq")).fetchall()]
    assert texts[:2] == ["[forgotten]"] * 2 and "long lines" in texts[2]
    assert [e.content for e in await store.get_structured("preferences.")] == ["long lines"]


async def test_a_forget_blanks_the_turns_of_that_record_only(tmp_path):
    await _setup(tmp_path)
    await _record("projects.atlas", "the launch")
    await _record("people.al", "fixes the barn")
    friend = {"kind": "person", "name": "Atlas"}                              # another record with the same name
    person = await _turn("who is my new friend?", "Your friend from Leeds.", data={"name": "Atlas", "note": "a friend"},
                         sources=[friend], type="person")
    bare = await _turn("who fixed the barn?", "He did.", data={"rows": [{"name": "al"}]})   # 2 letters: no name
    shown = await _turn("how is the launch?", "On time.", data={"project": {"kind": "project", "name": "atlas"}})
    await store.delete_structured("projects.atlas")
    await store.delete_structured("people.al")
    async with db.get_db() as c:
        turns = dict(await (await c.execute("SELECT id, text FROM chat_turns")).fetchall())
    assert turns == {person: "who is my new friend?", bare: "who fixed the barn?", shown: "[forgotten]"}


async def test_a_forget_blanks_a_name_in_any_script(tmp_path):
    await _setup(tmp_path)
    await _record("people.олена_коваль", "веде бюджет")
    shown = await _turn("хто веде бюджет?", "Вона.", data={"kind": "person", "name": "Олена Коваль"})
    said = await _turn("Що робить Олена Коваль?", "Бюджет.")
    part = await _turn("Олена дзвонила?", "Ні.")                              # a part of the name only
    await store.delete_structured("people.олена_коваль")
    async with db.get_db() as c:
        turns = dict(await (await c.execute("SELECT id, text FROM chat_turns")).fetchall())
    assert turns == {shown: "[forgotten]", said: "[forgotten]", part: "Олена дзвонила?"}


async def test_a_checkpoint_that_a_reader_blocks_logs_an_error(tmp_path, caplog):
    await _setup(tmp_path)
    await _task("one")
    keep, reader = sqlite3.connect(tmp_path / "ken.db"), sqlite3.connect(tmp_path / "ken.db")
    keep.execute("SELECT count(*) FROM kv").fetchone()                       # the other process: -wal stays
    reader.execute("BEGIN")
    reader.execute("SELECT count(*) FROM tasks").fetchone()                  # holds a snapshot
    await _task("two")
    with caplog.at_level(logging.ERROR, logger="ken.db"):
        await db.checkpoint(tries=1)
    assert "the next forget empties it" in caplog.text
    reader.close()
    await db.checkpoint()
    assert (tmp_path / "ken.db-wal").stat().st_size == 0
    keep.close()


async def test_the_forgets_from_before_leave_the_bus_once(tmp_path, monkeypatch):
    from .test_changes_table import OWNER, _send

    async def as_before(*_, **__):
        return None

    await _setup(tmp_path)
    await _send(OWNER, "remember", kind="preference", name="tone", note="short wabberquex lines")
    shown = await _turn("which tone?", "Short wabberquex lines.", data={"kind": "preference", "name": "tone"})
    other = await _turn("which tone for Mira?", "Warm.")                    # says "tone": no name, no data
    with monkeypatch.context() as m:                                          # a forget as before this version
        m.setattr(store, "_unsay", as_before)
        m.setattr(store, "_unchat", as_before)
        await _send(OWNER, "forget", kind="preference", name="tone")
    await asyncio.sleep(0.01)
    await _send(OWNER, "remember", kind="preference", name="tone", note="long wabberquex lines")   # a new life
    async with db.get_db() as c:
        await c.execute("DELETE FROM kv WHERE key='bus_unsaid'")
        await c.commit()
    keep = sqlite3.connect(tmp_path / "ken.db")                               # the other process: -wal stays
    keep.execute("SELECT count(*) FROM kv").fetchone()
    await db.init_db()
    raw = b"".join(p.read_bytes() for p in tmp_path.glob("ken.db*"))
    keep.close()
    assert b"short wabberquex" not in raw and b"long wabberquex" in raw
    async with db.get_db() as c:
        texts = [r[0] for r in await (await c.execute("SELECT text FROM inbox ORDER BY seq")).fetchall()]
        turns = dict(await (await c.execute("SELECT id, text FROM chat_turns")).fetchall())
    assert texts[:2] == ["[forgotten]"] * 2 and "long wabberquex" in texts[2]
    assert turns == {shown: "[forgotten]", other: "which tone for Mira?"}


async def test_an_older_database_fills_the_index_once(tmp_path, monkeypatch):
    await _setup(tmp_path)
    async with db.get_db() as c:                                              # as before this version
        await db._drop_search(c)
    await _task("book the ferry to Hvar")
    await _record("projects.hvar_trip", "two weeks on the island")
    from ken.consent import gate
    from ken.contracts import Proposal
    from ken.conversation import bus
    await gate.apply(Proposal(intent="event", content="paid the Hvar deposit", at=now_ms() - 60_000,
                              provenance=Provenance.USER_STATED), conversation_id=bus.MAIN, author="ken")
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


async def test_a_forget_takes_the_ask_turns_that_name_the_record_out_for_good(tmp_path):
    await _setup(tmp_path)
    await store.upsert_structured(StructuredEntry(id="people.zorblat", kind="people.zorblat", subject="Zorblat Kade",
                                                  content="runs the fund", provenance=Provenance.USER_STATED,
                                                  updated_at=now_ms()), change_note="t")
    said = await _turn("who runs the quimbly fund?", "Zorblat runs the quimbly fund.")
    shown = await _turn("what is in the vault?", "The quimbly plans.", data={"kind": "person", "name": "zorblat"})
    by_subject = await _turn("is Kade on the quimbly board?", "Yes, Zorblát Kade is.")      # the subject, an accent
    other = await _turn("when is the quimbly party?", "On Friday.")
    assert len((await _find("quimbly"))["asked"]) == 4
    await store.delete_structured("people.zorblat")
    assert [a["question"] for a in (await _find("quimbly"))["asked"]] == ["when is the quimbly party?"]
    async with db.get_db() as c:                                              # a later edit does not bring it back
        await c.execute("UPDATE chat_turns SET reply='Zorblat runs the quimbly fund, still.' WHERE id=?", (said,))
        await c.execute("DELETE FROM kv WHERE key='search_filled'")           # nor does a fill from scratch
        await c.commit()
    await db.init_db()
    assert [a["question"] for a in (await _find("quimbly"))["asked"]] == ["when is the quimbly party?"]
    async with db.get_db() as c:
        flags = dict(await (await c.execute("SELECT id, unsearched FROM chat_turns")).fetchall())
    assert flags == {said: 1, shown: 1, by_subject: 1, other: None}


async def test_kens_own_callers_never_get_ask_turns(tmp_path):
    from ken import dream
    await _setup(tmp_path)
    await _turn("what did Ilse say about the orchard?", "She wants pears.")
    find = {t.name: t for t in dream._tools()}["find"]
    assert "asked" not in json.loads(await find.fn(query="orchard"))          # the Dreamer: another model
    assert "asked" not in await _find("orchard", None)                        # any call from Ken's own code
    assert (await _find("orchard"))["asked"]                                  # the owner's request


async def test_rows_a_caller_cannot_see_do_not_change_its_order(tmp_path):
    await _setup(tmp_path)
    await _task("alpha one")
    await _task("beta two")
    await _task("beta three")
    before = _texts(await _find("alpha beta", CODER))
    for i in range(60):                                                       # the owner's chat: hidden from coder
        await _turn(f"alpha question {i}", "alpha answer")
    assert _texts(await _find("alpha beta", CODER)) == before


async def test_without_fts5_the_index_leaves_the_file(tmp_path, monkeypatch):
    await _setup(tmp_path)
    await _record("people.vorpal", "Vorpal keeps the snorgleblat key")
    monkeypatch.setattr(db, "fts5", lambda: False)
    await db.init_db()
    await store.delete_structured("people.vorpal")                           # a forget while the index is off
    async with db.get_db() as c:
        names = {r[0] for r in await (await c.execute("SELECT name FROM sqlite_master")).fetchall()}
    assert not {n for n in names if n.startswith("search")}
    assert b"gleblat" not in b"".join(p.read_bytes() for p in tmp_path.glob("ken.db*"))
    monkeypatch.undo()
    await db.init_db()                                                        # FTS5 again: filled again
    await _record("people.nim", "Nim keeps the spare key")
    assert [b["kind"] for b in (await _find("key"))["beliefs"]] == ["people.nim"]


async def test_an_sqlite_with_no_fts5_empties_the_index_it_cannot_drop(tmp_path):
    await _setup(tmp_path)
    await _record("people.vorpal", "Vorpal keeps the snorgleblat key")
    await _record("people.nim", "Nim keeps the spare key")

    class NoModule:                                    # a connection of an SQLite built without FTS5
        def __init__(self, c):
            self.c = c

        async def execute(self, sql, *args):
            if sql == "DROP TABLE IF EXISTS search":
                raise sqlite3.OperationalError("no such module: fts5")
            return await self.c.execute(sql, *args)

        def __getattr__(self, name):
            return getattr(self.c, name)
    async with db.get_db() as c:
        await db._drop_search(NoModule(c))
    await store.delete_structured("people.vorpal")    # a forget while the index is off
    assert b"gleblat" not in b"".join(p.read_bytes() for p in tmp_path.glob("ken.db*"))
    await db.init_db()                                 # FTS5 again: the fill drops the emptied index, fills anew
    assert [b["kind"] for b in (await _find("key"))["beliefs"]] == ["people.nim"]


async def test_as_of_lists_only_the_ask_turns_from_then(tmp_path):
    from datetime import datetime, timedelta
    await _setup(tmp_path)
    day = 86_400_000
    await _turn("is the kiln fixed?", "Not yet.", at=now_ms() - 10 * day)
    await _turn("and the kiln now?", "Fixed on Monday.", at=now_ms() - day)
    then = (datetime.now() - timedelta(days=5)).strftime("%Y-%m-%d")
    assert [a["question"] for a in (await _find("kiln", as_of=then))["asked"]] == ["is the kiln fixed?"]
    assert len((await _find("kiln"))["asked"]) == 2


async def test_find_says_it_matches_words_and_word_starts_only():
    desc = {t.name: t.description for t in await mcp_server.build_server().list_tools()}["find"]
    assert "never as text inside a word" in desc and "start of a word" in desc


async def test_a_word_inside_another_word_is_not_a_hit(tmp_path):
    await _setup(tmp_path)
    await _task("buy a notebook")
    await _task("book the venue")
    assert _texts(await _find("book")) == ["book the venue"]


async def _forget_named(kind: str, subject: str = "") -> None:
    await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject=subject, content="a note",
                                                  provenance=Provenance.USER_STATED, updated_at=now_ms()), change_note="t")
    await store.delete_structured(kind)


async def test_a_forgotten_person_takes_the_turns_that_say_a_part_of_the_name(tmp_path):
    await _setup(tmp_path)
    await _turn("did Ruth send the deck?", "Not yet.")                        # the first name only
    await _turn("is the deck for the Lindy hop?", "Yes.")                     # 'lin' inside a word: no name
    await _turn("what is in the quimbly deck?", "The fund plans.")           # its details, not its name: stays
    await _forget_named("people.ruth_lin", "Ruth Lin")
    assert sorted(a["question"] for a in (await _find("deck"))["asked"]) == [
        "is the deck for the Lindy hop?", "what is in the quimbly deck?"]


async def test_a_forgotten_preference_hides_only_the_turns_that_showed_it(tmp_path):
    await _setup(tmp_path)
    await _turn("how many hours did I log?", "Twelve hours.")                 # says the title, a common word
    await _turn("when do I start?", "After 10.", data={"kind": "preference", "name": "hours"})
    await _forget_named("preferences.hours")
    assert [a["question"] for a in (await _find("hours start log"))["asked"]] == ["how many hours did I log?"]


async def test_a_forget_never_hides_every_turn(tmp_path):
    await _setup(tmp_path)
    await _turn("ask Al about the barn", "He fixed it.")
    await _turn("is the barn painted?", "Red.")
    for kind in ("people._", "people.al", "projects.the"):                    # an empty, a short, a common name
        await _forget_named(kind)
    assert len((await _find("barn"))["asked"]) == 2
    assert [store._said(k, "") for k in ("people._", "people.al", "projects.the")] == [None] * 3
