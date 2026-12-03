"""The changes table: one row per committed write, in the write's own transaction. The current state is
a projection of it; a forget blanks the forgotten record's values; an old database gets its history once."""
import json
import os
import sqlite3

import pytest

from ken import db, mcp_server, principals
from ken.contracts import Action, ActionKind, Provenance
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import local_ms, new_id, now_ms

OWNER = ("owner", "mcp:user")
CODER = ("coder", "mcp:agent:coder")


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await principals.add("coder", ["read", "propose"])


async def _send(who, tool: str = "", token: str = "", edited: str = "", **args) -> None:
    kind = ActionKind.ACTION_RESPONSE if token else ActionKind.TOOL
    await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=kind, channel=who[1], token=token,
                                   text=edited if token else json.dumps({"tool": tool, "args": args}), at=now_ms(),
                                   principal=who[0]))
    await Engine().pump_inbox()


async def _yes(edited: str = "") -> None:
    for c in await mcp_server.pending_cards():
        await _send(OWNER, token=f"approve:{c['card_id']}", edited=edited)


async def _projection() -> dict:
    """The ledger as the changes table tells it: each record's fields, folded in order."""
    state: dict = {}
    async with db.get_db() as c:
        for r in await (await c.execute("SELECT tbl, record, op, diff FROM changes ORDER BY seq")).fetchall():
            if r["op"] == "deleted":
                state.pop((r["tbl"], r["record"]), None)
                continue
            row = state.setdefault((r["tbl"], r["record"]), {})
            row.update({f: now for f, (_, now) in json.loads(r["diff"]).items()})
    return {k: {f: v for f, v in row.items() if v is not None} for k, row in state.items()}


async def _ledger() -> dict:
    """The ledger tables as they are, in the same shape."""
    keys = {"links": ("src", "rel", "dst"), "task_deps": ("task", "depends_on")}
    out = {}
    async with db.get_db() as c:
        for tbl, fields in db.FIELDS.items():
            for r in await (await c.execute(f"SELECT * FROM {tbl}")).fetchall():
                key = json.dumps([r[k] for k in keys[tbl]]) if tbl in keys else r["id"]
                out[(tbl, key)] = {f: r[f] for f in fields if r[f] is not None}
    return out


async def _rows(tbl: str, record: str) -> list[dict]:
    async with db.get_db() as c:
        cur = await c.execute("SELECT * FROM changes WHERE tbl=? AND record=? ORDER BY seq", (tbl, record))
        return [dict(r) for r in await cur.fetchall()]


async def test_every_write_lands_a_row_and_the_ledger_is_their_projection(tmp_path):
    await _setup(tmp_path)
    await _send(OWNER, "remember", kind="project", name="Docs Site", note="The public docs.")
    await _yes()
    await _send(OWNER, "remember", kind="person", name="Nora Quist", note="Nora runs the docs team.",
                links=[{"kind": "project", "name": "Docs Site", "rel": "member"}])
    await _yes()
    await _send(OWNER, "add_task", text="ship the docs", project="Docs Site", owner="Nora Quist", deadline="2999-01-05")
    await _send(OWNER, "add_task", text="write the intro")
    await _send(OWNER, "add_task", text="old idea")
    for remove in (False, True, False):
        await _send(OWNER, "link_tasks", task="ship the docs", depends_on="write the intro", remove=remove)
    await _send(OWNER, "reschedule_task", task="ship the docs", deadline="2999-02-01")
    await _send(OWNER, "schedule_task", task="write the intro", start="2999-01-02T10:00", minutes=30)
    await _send(OWNER, "assign_task", task="write the intro", owner="Ruth")
    await _send(OWNER, "complete_task", task="write the intro")
    await _send(OWNER, "discard_task", task="old idea", reason="no time")
    await _send(OWNER, "log_event", text="met Nora about the docs")
    await _send(CODER, "log_event", text="coder shipped the build")             # an agent's event: a card
    await _yes()
    await _send(CODER, "remember", kind="person", name="Omar Haddad", note="Omar prints the zines.")
    await _yes(edited="Omar prints our zines.")                                 # the owner rewrote it
    for note in ("Keep it short.", "Keep it shorter."):
        await _send(OWNER, "remember", kind="preference", name="tone", note=note)
    await _send(OWNER, "forget", kind="preference", name="tone")               # fast-track: gone at once
    await _send(OWNER, "remember", kind="person", name="Nora Quist", note="Nora runs design now.")
    await _yes()
    await _send(CODER, "hydrate", items=[{"kind": "fact", "name": "office", "note": "The office is in Leeds."},
                                         {"kind": "fact", "name": "printer", "note": "The printer is slow."}])
    await _yes(edited=json.dumps({"printer": None}))                           # keep one, drop one
    assert await store.all_links() and {(t.project, t.owner) for t in await store.open_tasks()} >= {
        ("projects.docs_site", "people.nora_quist")}
    await _send(OWNER, "forget", kind="person", name="Nora Quist")             # links and task owner follow
    await _yes()
    await _send(OWNER, "forget", kind="project", name="Docs Site")             # the task leaves the project
    await _yes()

    ledger = await _ledger()
    assert {t for t, _ in ledger} == {"tasks", "events", "structured", "task_deps"}   # every link died with a record
    assert await _projection() == ledger
    (ship,) = [r for (t, _), r in ledger.items() if t == "tasks" and r["text"] == "ship the docs"]
    assert ship["owner"] != "people.nora_quist" and "project" not in ship        # the cascade landed, and so did its rows
    async with db.get_db() as c:
        diffs = [r[0] for r in await (await c.execute("SELECT diff FROM changes")).fetchall()]
    assert not [d for d in diffs if "nora_quist" in d or "docs_site" in d]       # a forgotten key leaves every row
    (omar,) = await _rows("structured", "people.omar_haddad")
    assert (omar["principal"], omar["provenance"], omar["evidence"]) == ("owner", "user_stated", "[]")
    async with db.get_db() as c:
        (n,) = await (await c.execute("SELECT count(*) FROM changes WHERE principal IS NULL")).fetchone()
    assert n == 0                                                               # every live row knows who


async def test_a_write_that_rolls_back_leaves_no_row(tmp_path):
    await _setup(tmp_path)
    async with db.get_db() as c:
        await store.add_task("ship it", Provenance.USER_STATED, conn=c)
        await c.rollback()
    assert await store.open_tasks() == [] and await _projection() == {}


async def test_an_agent_card_write_keeps_who_the_card_and_the_evidence(tmp_path):
    await _setup(tmp_path)
    await _send(CODER, "add_task", text="draft the post")
    (card,) = [c["card_id"] for c in await mcp_server.pending_cards()]
    await _yes()
    (task,) = await store.open_tasks()
    (row,) = await _rows("tasks", task.id)
    assert (row["op"], row["principal"], row["card"], row["provenance"]) == ("created", "coder", card, "user_instructed")
    stored = json.loads(row["diff"])["evidence"][1]                             # a field as the table stores it
    assert json.loads(row["evidence"]) == json.loads(stored) == [e.__dict__ for e in task.evidence]


async def test_a_forget_blanks_the_values_and_ends_the_history(tmp_path):
    await _setup(tmp_path)
    for note in ("Ruth runs ops.", "Ruth runs ops and hiring."):
        await _send(OWNER, "remember", kind="person", name="Ruth Lin", note=note)
        await _yes()
    await _send(OWNER, "forget", kind="person", name="Ruth Lin")
    await _yes()
    rows = await _rows("structured", "people.ruth_lin")
    assert [(r["op"], r["diff"], r["evidence"], r["principal"]) for r in rows] == [
        ("created", "{}", None, "owner"), ("updated", "{}", None, "owner"), ("deleted", "{}", None, "owner")]
    assert "runs ops" not in json.dumps(json.loads(await mcp_server.changes()))
    changed = [r["change"] for r in json.loads(await mcp_server.changes())["changes"] if r["change"] != "answered"]
    assert changed == ["forgotten", "updated", "created"]
    await _send(OWNER, "remember", kind="person", name="Ruth Lin", note="Ruth is back.")
    await _yes()
    (h,) = json.loads(await mcp_server.who_is("Ruth Lin"))["history"]
    assert h["what"] == "created"                                               # the old life is not her history


async def test_an_old_database_gets_its_history_once(tmp_path):
    await _setup(tmp_path)
    t = [local_ms("2026-11-20T10:00") + i * 60_000 for i in range(8)]
    ev = '[{"ref": "slack:1", "source": "slack"}]'
    log = [{"at": t[1], "by": "agent_inferred", "note": "proposed by kip", "who": "coder", "card": "c1"},
           {"at": t[2], "by": "user_instructed", "note": "approved by you", "who": "owner", "prev": "Ruth v1"}]
    old = [
        (("INSERT INTO structured (id, kind, subject, content, evidence, confidence, provenance, changelog, updated_at) "
          "VALUES ('people.ruth', 'people.ruth', 'Ruth', 'Ruth v2', ?, 0.8, 'user_instructed', ?, ?)"), (ev, json.dumps(log), t[2])),
        (("INSERT INTO structured (id, kind, subject, content, provenance, updated_at) "
          "VALUES ('projects.docs', 'projects.docs', '', 'The docs.', 'user_stated', ?)"), (t[0],)),
        ("INSERT INTO links (src, dst, rel, evidence, at) VALUES ('people.ruth', 'projects.docs', 'member', '[]', ?)", (t[1],)),
        (("INSERT INTO tasks (id, text, status, deadline, owner, completed_at, provenance, evidence, created_at) "
          "VALUES ('t1', 'ship it', 'done', ?, 'people.ruth', ?, 'user_stated', '[]', ?)"), (t[7] * 2, t[5], t[0])),
        (("INSERT INTO tasks (id, text, status, drop_reason, completed_at, provenance, created_at) "
          "VALUES ('t2', 'old idea', 'dropped', 'no time', ?, 'user_stated', ?)"), (t[6], t[0])),
        ("INSERT INTO tasks (id, text, status, provenance, created_at) VALUES ('t3', 'write intro', 'open', 'user_stated', ?)", (t[0],)),
        ("INSERT INTO task_deps (task, depends_on, at) VALUES ('t1', 't3', ?)", (t[3],)),
        ("INSERT INTO events (id, summary, at, provenance, evidence) VALUES ('e1', 'met Ruth', ?, 'user_stated', '[]')", (t[1],)),
        ("INSERT INTO events (id, summary, at, provenance, evidence) VALUES ('e2', 'the launch', ?, 'user_stated', '[]')",
         (local_ms("2999-01-01T10:00"),)),                                            # ahead, with no audit row
    ]
    audit = [("task_added", "t1", "by kip: added", t[0], "owner"), ("rescheduled", "t1", f"by kip: {t[7] * 2}", t[3], "coder"),
             ("linked", "t1", "by kip: depends on t3", t[3], "coder"), ("assigned", "t1", "by kip: people.ruth", t[4], "owner"),
             ("completed", "t1", "by kip: marked done", t[5], "owner"), ("event_logged", "e1", "by kip: logged", t[1], "owner"),
             ("forget_fast_track", "preferences.tone", "by kip: retired (fast-track)", t[6], "owner"),
             ("complete_noop", "t3", "by kip: not open", t[6], "owner")]                # not a change
    async with db.get_db() as c:
        for sql, args in old:
            await c.execute(sql, args)
        for kind, ref, reason, at, who in audit:
            await c.execute("INSERT INTO audit (id, kind, ref, reason, at, principal) VALUES (?,?,?,?,?,?)",
                            (new_id(), kind, ref, reason, at, who))
        await c.execute("DELETE FROM kv WHERE key='changes_backfilled'")              # a database from before it
        await c.commit()
    await db.init_db()
    await db.init_db()                                                                # once only
    assert await _projection() == await _ledger()
    assert (await _rows("events", "e2"))[0]["at"] <= now_ms()                          # logged by now, not in 2999
    out = json.loads(await mcp_server.changes(since="2026-11-20", now=t[7]))
    assert sorted((r["entry"], r["change"], r["who"]) for r in out["changes"]) == sorted([
        ("ruth", "created", "coder"), ("ruth", "updated", "owner"), ("ruth", "linked", None), ("docs", "created", None),
        ("ship it", "created", "owner"), ("ship it", "rescheduled", "coder"), ("ship it", "linked", "coder"),
        ("ship it", "assigned", "owner"), ("ship it", "done", "owner"), ("old idea", "created", None),
        ("old idea", "dropped", None), ("write intro", "created", None), ("met Ruth", "created", "owner"),
        ("tone", "forgotten", "owner")])
    history = json.loads(await mcp_server.who_is("Ruth"))["history"]
    assert [(h["what"], h["who"], h.get("was"), h.get("card_id"), h["detail"]) for h in history] == [
        ("updated", "owner", "Ruth v1", None, "approved by you"), ("created", "coder", None, "c1", "proposed by kip")]


async def test_two_writers_on_one_record_each_keep_a_true_was(tmp_path):
    """Each row's `was` is the value the row before it left, also when four writers race on one record."""
    import asyncio

    from ken.contracts import StructuredEntry
    await _setup(tmp_path)
    tid, _ = await store.add_task("ship it", Provenance.USER_STATED)

    async def save(i: int) -> None:
        await store.upsert_structured(StructuredEntry(id="facts.x", kind="facts.x", subject="", content=f"x {i}",
                                                      provenance=Provenance.USER_STATED), change_note=str(i))

    async def edit(i: int) -> None:
        if i % 2:
            await store.set_slot(tid, 4_000_000_000_000 + i, 30, "user")
        else:
            await store.set_task_owner(tid, f"people.p{i}")

    async def writer(n: int) -> None:                   # one writer, like the inbox pump or the Dreamer
        for i in range(n, 80, 4):
            await save(i)
            await edit(i)
    await asyncio.gather(*(writer(n) for n in range(4)))
    async with db.get_db() as c:
        rows = await (await c.execute("SELECT tbl, record, diff FROM changes ORDER BY seq")).fetchall()
    state: dict = {}
    for r in rows:
        held = state.setdefault((r["tbl"], r["record"]), {})
        for f, (was, now) in json.loads(r["diff"]).items():
            assert held.get(f) == was, (r["record"], f, was, held.get(f))
            held[f] = now
    assert await _projection() == await _ledger()


async def test_an_edit_row_keeps_the_evidence_that_its_diff_has_not(tmp_path):
    """The provenance and evidence columns hold what the diff cannot: why a commitment was closed."""
    await _setup(tmp_path)
    await _send(OWNER, "add_task", text="ship it")
    await _send(CODER, "complete_task", task="ship it")                       # the coder's report: a done? card
    await _yes()
    (task,) = await store.tasks_by_status(("done",))
    done = (await _rows("tasks", task.id))[-1]
    assert set(json.loads(done["diff"])) == {"status"}                          # no provenance, no evidence in it
    assert done["provenance"] == "user_instructed" and done["principal"] == "coder"
    assert [e["source"] for e in json.loads(done["evidence"])] == ["mcp:agent:coder"]


async def _call(who: tuple[str, str], tool: str, **args) -> dict:
    """One MCP tool call as `who` (principal, channel), through the tool's rights check."""
    p = await principals.resolve(who[0])
    tok, ptok = mcp_server._CALLER.set(who[1]), mcp_server._PRINCIPAL.set(p)
    try:
        res = await mcp_server.build_server().call_tool(tool, args)
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)
    return json.loads(res.content[0].text if getattr(res, "content", None) else str(res))


async def test_an_as_of_read_returns_the_value_from_before_a_change(tmp_path, monkeypatch):
    """The T1 check: a record and a commitment as they were between two changes, on every read that takes as_of."""
    await _setup(tmp_path)
    clock = [local_ms("2020-01-01T09:00")]
    monkeypatch.setattr(store, "now_ms", lambda: clock[0])
    await _send(OWNER, "remember", kind="project", name="Docs Site", note="The public docs.")
    await _yes()
    await _send(OWNER, "add_task", text="ship the docs", project="Docs Site", deadline="2999-01-05")
    clock[0] = local_ms("2020-01-10T09:00")
    await _send(OWNER, "remember", kind="project", name="Docs Site", note="The docs and the blog.")
    await _yes()
    await _send(OWNER, "reschedule_task", task="ship the docs", deadline="2999-02-01")
    await _send(OWNER, "add_task", text="write the intro")
    (tid,) = [t.id for t in await store.open_tasks() if t.text == "ship the docs"]

    then = {"as_of": "2020-01-05"}
    who = await _call(OWNER, "who_is", name="Docs Site", **then)
    assert who["note"] == "The public docs." and who["updated"].startswith("2020-01-01")
    assert [h["what"] for h in who["history"]] == ["created"]
    assert (await _call(OWNER, "who_is", name="Docs Site"))["note"] == "The docs and the blog."
    rows = (await _call(OWNER, "tasks", status="all", **then))["tasks"]
    assert [(r["text"], r["deadline"]) for r in rows] == [("ship the docs", "2999-01-05")]
    assert len((await _call(OWNER, "tasks"))["tasks"]) == 2
    assert (await _call(OWNER, "get_context", task_id=tid, **then))["task"]["deadline"] == "2999-01-05"
    (project,) = (await _call(OWNER, "world", **then))["projects"]
    assert project["note"] == "The public docs." and project["open"] == 1
    found = await _call(OWNER, "find", query="docs", **then)
    assert [b["note"] for b in found["beliefs"]] == ["The public docs."]
    # before the record existed: nothing
    assert (await _call(OWNER, "who_is", name="Docs Site", as_of="2019-12-31"))["known"] is False
    assert (await _call(OWNER, "tasks", as_of="2019-12-31"))["tasks"] == []
    assert list(tmp_path.glob("*.as-of.db")) == []                             # each copy is removed after its read


async def test_as_of_needs_decide_and_never_brings_back_a_forgotten_record(tmp_path, monkeypatch):
    await _setup(tmp_path)
    clock = [local_ms("2020-01-01T09:00")]
    monkeypatch.setattr(store, "now_ms", lambda: clock[0])
    await _send(OWNER, "remember", kind="person", name="Ruth Lin", note="Ruth runs ops.")
    await _yes()
    await _send(OWNER, "remember", kind="project", name="Secret Merger", note="Buy the rival.")
    await _yes()
    await _send(OWNER, "add_task", text="draft the memo", project="Secret Merger", owner="Ruth Lin")
    clock[0] = local_ms("2020-01-10T09:00")
    for kind, name in (("person", "Ruth Lin"), ("project", "Secret Merger")):
        await _send(OWNER, "forget", kind=kind, name=name)
        await _yes()
    then = {"as_of": "2020-01-05"}
    assert (await _call(OWNER, "who_is", name="Ruth Lin", **then))["known"] is False
    assert (await _call(OWNER, "world", **then))["people"] == []
    assert "runs ops" not in json.dumps(await _call(OWNER, "find", query="Ruth ops", **then))
    # the commitment holds then what it holds now: no project, its owner's name as given, never the record
    (now,) = (await _call(OWNER, "tasks"))["tasks"]
    (was,) = (await _call(OWNER, "tasks", filter="secret merger", **then))["tasks"]
    assert (was["project"], was["owner"]) == (None, now["owner"]) and "ruth_lin" not in json.dumps(was)
    for tool, args in (("who_is", {"name": "Ruth Lin"}), ("world", {}), ("tasks", {}), ("find", {"query": "ops"})):
        assert (await _call(CODER, tool, **args, **then))["outcome"] == "forbidden"     # read only: no past values
    assert "outcome" not in await _call(CODER, "world")


async def test_a_dated_write_happens_at_its_at(tmp_path, monkeypatch):
    await _setup(tmp_path)
    clock = [local_ms("2020-01-01T09:00")]
    monkeypatch.setattr(store, "now_ms", lambda: clock[0])
    await _send(OWNER, "add_task", text="ship it")
    clock[0] = local_ms("2020-01-10T09:00")
    await _send(OWNER, "complete_task", task="ship it", at="2020-01-03T10:00")
    (task,) = await store.tasks_by_status(("done",))
    done = local_ms("2020-01-03T10:00")
    assert (task.completed_at, task.changed_at) == (done, done)
    row = (await _rows("tasks", task.id))[-1]
    assert (row["valid_from"], row["at"]) == (done, clock[0])
    for as_of, status in (("2020-01-03T09:00", "open"), ("2020-01-03T11:00", "done")):
        (r,) = (await _call(OWNER, "tasks", status="all", as_of=as_of))["tasks"]
        assert r["status"] == status



async def test_the_upgrade_takes_a_forgotten_key_out_as_the_forget_left_it(tmp_path, monkeypatch):
    """Rows from before db.unname: the key goes, but the commitment's later project and owner never replace it."""
    await _setup(tmp_path)
    clock = [local_ms("2020-01-01T09:00")]
    monkeypatch.setattr(store, "now_ms", lambda: clock[0])
    for kind, name in (("project", "Secret Merger"), ("project", "Open Day"), ("person", "Ruth Lin")):
        await _send(OWNER, "remember", kind=kind, name=name, note=f"{name} notes.")
        await _yes()
    await _send(OWNER, "add_task", text="draft the memo", project="Secret Merger", owner="Ruth Lin")
    unname = db.unname

    async def blank_only(c, kind: str) -> None:                                  # a forget before db.unname (#66)
        await c.execute("UPDATE changes SET diff='{}', evidence=NULL WHERE (tbl='structured' AND record=?1) OR (tbl='links' "
                        "AND (json_extract(record, '$[0]')=?1 OR json_extract(record, '$[2]')=?1))", (kind,))
    monkeypatch.setattr(db, "unname", blank_only)
    clock[0] = local_ms("2020-01-10T09:00")
    for kind, name in (("project", "Secret Merger"), ("person", "Ruth Lin")):
        await _send(OWNER, "forget", kind=kind, name=name)
        await _yes()
    (task,) = await store.open_tasks()
    given = task.owner                                                           # the name the forget wrote
    clock[0] = local_ms("2020-01-20T09:00")
    await store.set_task_project(task.id, "projects.open_day")
    await _send(OWNER, "assign_task", task="draft the memo", owner="Bob")
    monkeypatch.setattr(db, "unname", unname)
    async with db.get_db() as c:
        await c.execute("DELETE FROM kv WHERE key='changes_unnamed'")
        await c.commit()
    await db.init_db()
    for as_of in ("2020-01-05", "2020-01-15"):
        (r,) = (await _call(OWNER, "tasks", as_of=as_of))["tasks"]
        assert (r["project"], r["owner"]) == (None, given), as_of
    async with db.get_db() as c:
        diffs = [r[0] for r in await (await c.execute("SELECT diff FROM changes")).fetchall()]
    assert not [d for d in diffs if "secret_merger" in d or "ruth_lin" in d]

async def test_as_of_keeps_a_not_null_field_that_no_row_knows(tmp_path):
    """An old save whose changelog starts with `prev` has no older provenance: the field keeps its value."""
    await _setup(tmp_path)
    t = local_ms("2020-01-10T10:00")
    log = [{"at": t, "by": "user_stated", "note": "approved by you", "who": "owner", "prev": "Ruth v1"}]
    async with db.get_db() as c:
        await c.execute("INSERT INTO structured (id, kind, subject, content, provenance, changelog, updated_at) "
                        "VALUES ('people.ruth', 'people.ruth', 'Ruth', 'Ruth v2', 'user_stated', ?, ?)", (json.dumps(log), t))
        await c.execute("DELETE FROM kv WHERE key='changes_backfilled'")
        await c.commit()
    await db.init_db()
    assert (await _call(OWNER, "who_is", name="Ruth", as_of="2020-01-05"))["note"] == "Ruth v1"


async def test_as_of_takes_each_field_from_valid_time_not_from_write_order(tmp_path, monkeypatch):
    await _setup(tmp_path)
    clock = [local_ms("2020-01-01T09:00")]
    monkeypatch.setattr(store, "now_ms", lambda: clock[0])
    await _send(OWNER, "add_task", text="ship it")
    (task,) = await store.open_tasks()
    clock[0] = local_ms("2020-01-10T09:00")
    await store.adopt_onto_task(task.id, deadline=local_ms("2999-01-05T09:00"))   # leaves changed_at as it was
    await _send(OWNER, "reschedule_task", task="ship it", deadline="2999-02-01", at="2020-01-05T10:00")
    for as_of, deadline in (("2020-01-03", None), ("2020-01-07", "2999-02-01"), ("2020-01-11", "2999-02-01")):
        (r,) = (await _call(OWNER, "tasks", as_of=as_of))["tasks"]
        assert r["deadline"] == deadline, as_of


async def test_a_date_alone_is_its_whole_day_and_an_event_counts_from_when_it_happened(tmp_path, monkeypatch):
    await _setup(tmp_path)
    clock = [local_ms("2020-01-05T23:59:59.500")]
    monkeypatch.setattr(store, "now_ms", lambda: clock[0])
    await _send(OWNER, "add_task", text="ship it")
    for as_of, n in (("2020-01-05", 1), ("20200105", 1), ("2020-01-04", 0)):
        assert len((await _call(OWNER, "tasks", as_of=as_of))["tasks"]) == n, as_of
    clock[0] = local_ms("2020-01-10T09:00")
    await _send(OWNER, "log_event", text="met Nora about the docs", when="2020-01-03T10:00")
    assert [e["what"] for e in (await _call(OWNER, "find", query="Nora", as_of="2020-01-05"))["events"]] == [
        "met Nora about the docs"]


async def test_an_as_of_copy_never_outlives_its_read(tmp_path):
    await _setup(tmp_path)
    gone = tmp_path / "x.as-of.db"                         # a read cancelled before the copy was made
    with pytest.raises(sqlite3.OperationalError):
        store._rewind(db.db_path(), gone, now_ms())
    assert not gone.exists()
    old, fresh = tmp_path / "y.as-of.db", tmp_path / "z.as-of.db"
    for p in (old, fresh):
        p.write_text("")
    os.utime(old, (0, 0))                                  # left by a process that died during its read
    await db.init_db()
    assert not old.exists() and fresh.exists()
