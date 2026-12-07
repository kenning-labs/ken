"""The author tag of Ken's own writes got a new value (db.KEN). A database from before gets it once, at its
open: only where the engine wrote the tag, never in the owner's own words. The tag before is db._KEN_WAS."""
import json
import re

from ken import db, maintain, mcp_server
from ken.consent import gate
from ken.contracts import Action, ActionKind, Provenance
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms

from .test_changes_table import CODER, OWNER, _send, _setup

OLD, NEW = db._KEN_WAS, db.KEN
DAY = 86_400_000
# the owner's own words: a person with the old tag as a name, and a line that looks like the engine's own
PERSON, WORDS = OLD.title(), f'send {OLD} the venue list "via": "{OLD}"; proposed by {OLD}'
# where the engine writes the tag: the columns that the step changes
PLACES = {("pending", "author"), ("pending", "meta"), ("outbox", "author"), ("audit", "reason"), ("audit", "ref"),
          ("changes", "note"), ("structured", "changelog"), ("stats", "name")}


class _Reader:
    """The reconciler's model: it only answers."""
    async def complete(self, system, messages, *, tools=None):
        return "Noted."


async def _tables(c) -> list[str]:
    cur = await c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'search%' "
                          "AND name NOT LIKE 'sqlite_%' AND name != 'kv' ORDER BY name")
    return [r[0] for r in await cur.fetchall()]


async def _dump() -> dict:
    """Every row of every table, as stored."""
    async with db.get_db() as c:
        return {t: [tuple(r) for r in await (await c.execute(f"SELECT * FROM {t} ORDER BY rowid")).fetchall()]
                for t in await _tables(c)}


async def _age() -> int:
    """The database as the engine wrote it before: the old tag in each place where the tag is now, as a whole
    word. No text of this test holds the new tag as a word, so each one found is the engine's own. Returns how
    many cells changed."""
    word, n = re.compile(rf"(?<![\w.]){NEW}(?![\w.])"), 0
    async with db.get_db() as c:
        for t in await _tables(c):
            for r in await (await c.execute(f"SELECT rowid AS n_, * FROM {t}")).fetchall():
                for col in r.keys()[1:]:
                    if isinstance(r[col], str) and word.search(r[col]):
                        await c.execute(f"UPDATE {t} SET {col}=? WHERE rowid=?", (word.sub(OLD, r[col]), r["n_"]))
                        n += 1
        await c.execute("DELETE FROM kv WHERE key='author_retagged'")       # a database from before the step
        await c.commit()
    return n


async def _cells(word: str) -> list[tuple]:
    """(table, column) of each cell that holds `word` as a whole word."""
    find = re.compile(rf"(?<![\w.]){word}(?![\w.])")
    async with db.get_db() as c:
        return [(t, col) for t in await _tables(c) for r in await (await c.execute(f"SELECT * FROM {t}")).fetchall()
                for col, v in zip(r.keys(), r, strict=True) if isinstance(v, str) and find.search(v)]


async def _open(task_id: str) -> list[str]:
    async with db.get_db() as c:
        cur = await c.execute("SELECT ask_id FROM pending WHERE meta LIKE ?", (f'%"task_id": "{task_id}"%',))
        return [r[0] for r in await cur.fetchall()]


async def test_a_database_from_before_gets_the_tag_once_and_only_where_the_engine_wrote_it(tmp_path):
    await _setup(tmp_path)
    now = now_ms()
    # what the engine writes: an agent's report (an act card), the maintainer's card, an answered card, a record
    # that a card saved, a record saved at once, commitment edits, a message and its reply
    await _send(OWNER, "add_task", text=WORDS)
    await store.add_task("book the hall", Provenance.USER_STATED, deadline=now - 14 * DAY)
    await _send(OWNER, "add_task", text="pay the caterer")
    by_text = {t.text: t.id for t in await store.open_tasks()}
    words, hall, caterer = by_text[WORDS], by_text["book the hall"], by_text["pay the caterer"]
    await _send(CODER, "complete_task", task=WORDS)                               # "done?": open across the step
    await _send(CODER, "complete_task", task="pay the caterer")
    await _send(OWNER, token=f"approve:{(await _open(caterer))[0]}")              # answered before the step
    assert (await maintain.run_once(now))["stale_cards"] == 1                     # "drop it?" on the hall
    await _send(CODER, "remember", kind="person", name=PERSON, note=f"{PERSON} runs the venue. {WORDS}")
    await _send(OWNER, token=f"approve:{(await mcp_server.pending_cards())[-1]['card_id']}")
    await _send(OWNER, "remember", kind="preference", name="tone", note=f"Write to {OLD} in short lines.")
    await _send(OWNER, "assign_task", task="book the hall", owner=PERSON)
    await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.MESSAGE, channel=OWNER[1],
                                   text=f"(via phone) {WORDS}", at=now_ms(), principal=OWNER[0]))
    eng = Engine()
    eng.llm = _Reader()
    await eng.pump_inbox()
    async with db.get_db() as c:
        # what an older engine left: a record's changelog, an agent's error row and its run counters
        log = [{"at": now, "by": "agent_inferred", "note": f"proposed by {NEW}"},
               {"at": now, "by": "user_instructed", "note": f"approved by you; proposed by {NEW}", "prev": WORDS}]
        await c.execute("UPDATE structured SET changelog=? WHERE id='preferences.tone'", (json.dumps(log),))
        await c.execute("INSERT INTO audit (id, kind, ref, reason, at) VALUES (?, 'agent_error', ?, 'RuntimeError()', ?)",
                        (new_id(), NEW, now))
        await c.executemany("INSERT INTO stats (name, count, last_at) VALUES (?, 3, ?)",
                            [(f"run:{NEW}", now), (f"spoke:{NEW}", now)])
        # the owner's own words in the places that look like the engine's
        await c.execute("INSERT INTO audit (id, kind, ref, reason, at) VALUES (?, 'collapsed', ?, ?, ?)",
                        (new_id(), f"people.{OLD}", f"by you: {WORDS}", now))
        await c.execute("INSERT INTO audit (id, kind, ref, reason, at) VALUES (?, 'consent_approve_task', ?, 'by you', ?)",
                        (new_id(), OLD, now))
        await c.execute("INSERT INTO changes (tbl, record, op, diff, note, at) VALUES ('structured', ?, 'updated', '{}', ?, ?)",
                        (f"people.{OLD}", f"merged people.{OLD}; approved by you", now))
        await c.commit()
    before, mine = await _dump(), await _cells(OLD)
    assert set(await _cells(NEW)) == PLACES and mine

    # the database from before: the new code does not find its open card
    assert await _age() and await _cells(NEW) == []
    assert await gate._open_task_card(bus.MAIN, words) is None
    await db.init_db()                                                            # the open: the step runs
    assert await _dump() == before                                                # the tag in each place; nothing else moved
    assert await _cells(OLD) == mine                                              # the owner's words stay

    # the open cards are found: a task still has one card
    (card,) = await _open(words)
    assert (await gate._open_task_card(bus.MAIN, words))["ask_id"] == card
    assert (await maintain._open_question(hall))["ask_id"] == (await _open(hall))[0]
    await _send(CODER, "complete_task", task=WORDS)                               # a second report: the same card
    assert await _open(words) == [card]
    assert await maintain.stale_cards(await store.open_tasks(), now) == 0 and len(await _open(hall)) == 1
    # the card API says the tag, and the old card is answered
    assert {c["raised_by"] for c in await mcp_server.pending_cards()} == {NEW}
    await _send(OWNER, token=f"approve:{card}")
    assert (await store.task_by_id(words)).status == "done" and await _open(words) == []
    answered = json.loads(await mcp_server.cards(status="answered"))["cards"]
    assert len(answered) == 3 and {c["raised_by"] for c in answered} == {NEW}
    history = json.loads(await mcp_server.who_is(PERSON))["history"]
    assert [h["detail"] for h in history] == [f"merged people.{OLD}; approved by you", f"approved by you; proposed by {NEW}"]
    # the replies from before are the reconciler's own turns
    assert {"role": "assistant", "content": "Noted."} in await bus.history(bus.MAIN, author=NEW)

    # a second open changes nothing, and the step finds nothing more
    async with db.get_db() as c:
        flag = tuple(await (await c.execute("SELECT * FROM kv WHERE key='author_retagged'")).fetchone())
        assert int(flag[1]) > 0 and await db._retag(c) == 0
    again = await _dump()
    await db.init_db()
    async with db.get_db() as c:
        assert tuple(await (await c.execute("SELECT * FROM kv WHERE key='author_retagged'")).fetchone()) == flag
    assert await _dump() == again
