"""The reads for the ledger screens: changes() (what changed, who changed it), an entry's history in
who_is, agents as commitment owners with an owner filter, and a token's last-used time."""
import json
import sqlite3

import httpx

from ken import db, mcp_server, principals
from ken.agents.base import Context
from ken.capabilities import Proposer
from ken.captures import Captures
from ken.contracts import Action, ActionKind, Provenance, StructuredEntry
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import local_ms, new_id, now_ms

OWNER = ("owner", "mcp:user")
CODER = ("coder", "mcp:agent:coder")


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()


async def _old_data(sql: str, *args) -> None:
    """A row as a Ken from before the changes table wrote it, then the upgrade's backfill."""
    async with db.get_db() as c:
        await c.execute(sql, args)
        await c.execute("DELETE FROM kv WHERE key='changes_backfilled'")
        await c.commit()
    await db.init_db()


async def _send(who: tuple[str, str], tool: str = "", token: str = "", **args) -> None:
    """One inbound action from `who` (principal, channel), applied by the engine at once."""
    kind = ActionKind.ACTION_RESPONSE if token else ActionKind.TOOL
    await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=kind, channel=who[1], token=token,
                                   text="" if token else json.dumps({"tool": tool, "args": args}), at=now_ms(),
                                   principal=who[0]))
    await Engine().pump_inbox()


async def _as(p: principals.Principal, tool: str, **args) -> dict:
    srv = mcp_server.build_server()
    tok, ptok = mcp_server._CALLER.set(p.channel), mcp_server._PRINCIPAL.set(p)
    try:
        res = await srv.call_tool(tool, args)
    finally:
        mcp_server._PRINCIPAL.reset(ptok)
        mcp_server._CALLER.reset(tok)
    return json.loads(res.content[0].text if getattr(res, "content", None) else str(res))


async def _ledger(tmp_path) -> tuple[str, str]:
    """The owner adds a commitment, the coder proposes a person (a card), the owner says yes, then
    marks the commitment done. Returns (task id, card id)."""
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    await _send(OWNER, "add_task", text="ship the release notes")
    (task,) = await store.open_tasks()
    await _send(CODER, "remember", kind="person", name="Nora Quist", note="Nora runs the docs team.")
    (card,) = [c["card_id"] for c in await mcp_server.pending_cards()]
    await _send(OWNER, token=f"approve:{card}")
    await _send(OWNER, "complete_task", task=task.id)
    return task.id, card


def _rows(out: dict) -> set:
    return {(r["entry"], r["kind"], r["change"], r["who"], r["by"], r.get("card_id")) for r in out["changes"]}


async def test_changes_says_what_changed_today_and_who_changed_it(tmp_path):
    task, card = await _ledger(tmp_path)
    out = json.loads(await mcp_server.changes())               # the owner (stdio): every kind, every card
    assert _rows(out) == {("ship the release notes", "tasks", "created", "owner", "owner", None),
                          ("nora quist", "people", "created", "coder", "agent", card),   # coder's, through the card
                          ("nora quist", "people", "answered", "owner", "owner", card),
                          ("ship the release notes", "tasks", "done", "owner", "owner", None)}
    assert out["changes"][0]["change"] == "done" and out["changes"][0]["task_id"] == task   # newest first
    answered = next(r for r in out["changes"] if r["change"] == "answered")
    assert answered["answer"] == "yes" and answered["raised_by"] == "coder" and answered["type"] == "fact"
    assert out["changes"][0]["field"] == "Status" and out["changes"][0]["now"] == "Done"     # what the change did
    assert next(r for r in out["changes"] if r["entry"] == "nora quist" and r["change"] == "created")["now"]
    hour = out["changes"][0]["at"][:13]
    # the yes that wrote nora quist is that write: counted once (in `answers`, it still counts as an answer)
    assert out["counts"] == {"by_kind": {"tasks": 2, "people": 1}, "by_hour": {hour: 3}, "by_who": {"owner": 2, "coder": 1},
                             "answers": {"coder": {"yes": 1}}, "answers_by_type": {"fact": {"yes": 1}}}
    assert out["since"].endswith("T00:00") and "more" not in out
    assert json.loads(await mcp_server.changes(since="2999-01-01"))["changes"] == []
    assert json.loads(await mcp_server.changes(until="2000-01-01"))["changes"] == []   # a window that ends before them
    assert len(json.loads(await mcp_server.changes(until="2999-01-01"))["changes"]) == 4
    assert "error" in json.loads(await mcp_server.changes(since="yesterday-ish"))
    assert "error" in json.loads(await mcp_server.changes(until="soon"))


async def test_a_change_at_exactly_until_is_in_the_window(tmp_path):
    await _setup(tmp_path)
    at = local_ms("2026-12-03T10:00")
    await _old_data("INSERT INTO structured (id, kind, subject, content, provenance, changelog, updated_at) "
                    "VALUES ('projects.x', 'projects.x', '', 'x', 'user_stated', json_array(json_object("
                    "'at', ?, 'by', 'user_stated', 'note', 'n', 'who', 'owner')), ?)", at, at)

    async def window(until: str) -> list:
        return json.loads(await mcp_server.changes(since="2026-12-03T09:00", until=until, now=at + 60_000))["changes"]
    assert [r["entry"] for r in await window("2026-12-03T10:00")] == ["x"]
    assert await window("2026-12-03T09:59") == []


async def test_a_caller_sees_only_the_kinds_it_reads_and_its_own_cards(tmp_path):
    await _ledger(tmp_path)
    tasks_only = await _as(principals.Principal("ops", frozenset({"read:tasks"})), "changes")
    assert {(r["kind"], r["change"]) for r in tasks_only["changes"]} == {("tasks", "created"), ("tasks", "done")}
    assert tasks_only["counts"]["by_kind"] == {"tasks": 2}
    people_only = await _as(principals.Principal("hr", frozenset({"read:people"})), "changes")
    assert {r["change"] for r in people_only["changes"]} == {"created"}            # another caller's card: hidden
    coder = await _as(principals.Principal("coder", frozenset({"read", "propose"})), "changes")
    answered = [r for r in coder["changes"] if r["change"] == "answered"]
    assert len(answered) == 1 and "raised_by" not in answered[0]                    # its own card, no raiser named
    assert (await _as(principals.Principal("w", frozenset({"propose"})), "changes"))["outcome"] == "forbidden"
    assert mcp_server.REQUIRES["changes"] == "read:any"


async def test_a_change_from_ken_itself_and_one_from_before_who_was_kept(tmp_path):
    await _setup(tmp_path)
    await _old_data("INSERT INTO structured (id, kind, subject, content, provenance, changelog, updated_at) "   # no `who`
                    "VALUES ('projects.x', 'projects.x', '', 'x', 'user_stated', json_array(json_object("
                    "'at', ?, 'by', 'user_stated', 'note', 'old')), ?)", now_ms(), now_ms())
    await store.upsert_structured(StructuredEntry(id="facts.office", kind="facts.office", subject="", content="Leeds",
                                                  provenance=Provenance.USER_STATED), change_note="seed")
    who = {r["entry"]: (r["who"], r["by"]) for r in json.loads(await mcp_server.changes())["changes"]}
    assert who == {"office": ("ken", "ken"), "x": (None, None)}


async def test_who_is_gives_the_entry_history_newest_first(tmp_path):
    await _setup(tmp_path)
    for i in range(25):
        tok = db.WHO.set("coder" if i == 24 else "owner")
        try:
            await store.upsert_structured(StructuredEntry(id="people.nora", kind="people.nora", subject="Nora",
                                                          content=f"Nora, note {i}", provenance=Provenance.USER_STATED),
                                          change_note=f"step {i}")
        finally:
            db.WHO.reset(tok)
    history = json.loads(await mcp_server.who_is("Nora"))["history"]
    assert len(history) == mcp_server.HISTORY_CAP == 20
    assert history[0] == {"when": history[0]["when"], "who": "coder", "by": "agent", "what": "updated",
                          "detail": "step 24", "was": "Nora, note 23"}
    assert [h["detail"] for h in history[:3]] == ["step 24", "step 23", "step 22"]
    assert all(h["what"] == "updated" for h in history)          # the first save (created) is past the cap
    await store.upsert_structured(StructuredEntry(id="people.sam", kind="people.sam", subject="Sam", content="Sam",
                                                  provenance=Provenance.USER_STATED), change_note="seed")
    assert [h["what"] for h in json.loads(await mcp_server.who_is("Sam"))["history"]] == ["created"]


async def test_an_agent_owns_a_commitment_by_its_name_and_tasks_filter_by_owner(tmp_path):
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    await principals.add("writer", ["read", "propose"])
    for kind in ("people.ruth", "people.writer"):
        await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject="", content="a person",
                                                      provenance=Provenance.USER_STATED), change_note="seed")
    ctx = Context(conversation_id=bus.MAIN, now=now_ms())
    ctx.propose = Proposer(conversation_id=bus.MAIN, author="kip")
    cap = Captures(ctx, provenance=Provenance.USER_INSTRUCTED)
    for text, owner in (("fix the build", "Coder"), ("review the deck", "Ruth"), ("call the printer", "Omar"),
                        ("draft the post", "writer"), ("pay the invoice", ""), ("tidy the repo", "")):
        await cap.add_task(text, owner=owner)
    await cap.assign_task("tidy the repo", owner="coder")
    owners = {t.text: t.owner for t in await store.open_tasks()}
    assert owners == {"fix the build": "principal:coder", "tidy the repo": "principal:coder",
                      "review the deck": "people.ruth", "call the printer": "Omar",
                      "draft the post": "people.writer",          # a person Ken holds wins over an agent's name
                      "pay the invoice": None}

    async def mine(owner: str) -> dict:
        return {r["text"]: r["owner_type"] for r in json.loads(await mcp_server.tasks(owner=owner))["tasks"]}
    assert await mine("coder") == await mine("principal:coder") == {"fix the build": "agent", "tidy the repo": "agent"}
    assert await mine("ruth") == {"review the deck": "person"}
    assert await mine("Omar") == {"call the printer": "person"}
    assert await mine("me") == {"pay the invoice": None}
    assert len(await mine("")) == 6


async def test_a_token_says_when_it_was_last_used(tmp_path, monkeypatch):
    await _setup(tmp_path)
    token, _ = await principals.add("coder", ["read:tasks"])
    other, _ = await principals.add("grok", ["propose"])
    gone, _ = await principals.add("old", ["read"])
    await principals.revoke("old")

    async def used() -> dict:
        return {p["id"]: [t["last_used_at"] for t in p["tokens"]] for p in await principals.listing()}
    assert await used() == {"coder": [None], "grok": [None], "old": [None]}
    clock = [1_000_000]
    monkeypatch.setattr(principals, "now_ms", lambda: clock[0])
    assert (await principals.by_token(token)).id == "coder"
    assert (await used())["coder"] == [None]                 # authenticating alone stamps nothing
    await principals.touch(token)
    clock[0] += 30_000                                       # within the minute: no second write
    await principals.touch(token)
    assert await used() == {"coder": [1_000_000], "grok": [None], "old": [None]}
    clock[0] += 31_000
    await principals.touch(token)
    assert (await used())["coder"] == [1_061_000]
    await principals.touch(gone)                             # a revoked token stays as it was
    assert (await used())["old"] == [None]
    monkeypatch.undo()
    app = mcp_server.http_app("owner-secret")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        assert (await c.get("/today", headers={"authorization": f"Bearer {other}"})).status_code == 403
        assert (await c.get("/today", headers={"authorization": f"Bearer {gone}"})).status_code == 401
        listed = (await c.get("/tokens", headers={"authorization": "Bearer owner-secret"})).json()["principals"]
        assert {p["id"]: p["tokens"][0]["last_used_at"] for p in listed}["grok"] is None   # refused: not "Connected"
        assert (await c.post("/", headers={"authorization": f"Bearer {other}"}, json={"text": "hi"})).status_code < 400
        listed = (await c.get("/tokens", headers={"authorization": "Bearer owner-secret"})).json()["principals"]
    used_at = {p["id"]: p["tokens"][0]["last_used_at"] for p in listed}
    assert used_at["grok"] and used_at["old"] is None        # a call that worked: used


async def test_a_locked_database_never_fails_a_good_token(tmp_path, monkeypatch):
    await _setup(tmp_path)
    token, _ = await principals.add("coder", ["read:tasks"])
    monkeypatch.setattr(db, "_BUSY_TIMEOUT_MS", 100)
    other = sqlite3.connect(str(tmp_path / "ken.db"))
    other.execute("BEGIN IMMEDIATE")                        # another process holds the write lock
    try:
        assert (await principals.by_token(token)).id == "coder"
    finally:
        other.rollback()
        other.close()


async def test_each_action_writes_as_its_sender_and_nothing_leaks_after(tmp_path):
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    for who, tool, args in ((OWNER, "add_task", {"text": "ship the notes"}), (CODER, "log_event", {"text": "coder shipped"}),
                            (OWNER, "log_event", {"text": "owner met Ruth"})):
        await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.TOOL, channel=who[1],
                                       text=json.dumps({"tool": tool, "args": args}), at=now_ms(), principal=who[0]))
    await Engine().pump_inbox()                              # back to back, in one pump
    assert db.WHO.get() == "" and db.CARD.get() == ""
    await db.audit("completed", "after", "a write after the pump, in the same task")
    async with db.get_db() as c:
        rows = [dict(r) for r in await (await c.execute(
            "SELECT kind, ref, principal FROM audit WHERE kind IN ('task_added', 'event_logged', 'completed') ORDER BY rowid")).fetchall()]
    assert [(r["kind"], r["principal"]) for r in rows] == [("task_added", "owner"), ("event_logged", "owner"),
                                                           ("completed", "")]   # the coder's event waits on a card


async def test_a_value_the_owner_rewrote_on_a_card_is_the_owners(tmp_path):
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    await _send(CODER, "remember", kind="person", name="Nora Quist", note="Nora runs the docs team.")
    (card,) = [c["card_id"] for c in await mcp_server.pending_cards()]
    await bus.append_action(Action(id=new_id(), conversation_id=bus.MAIN, kind=ActionKind.ACTION_RESPONSE,
                                   channel="mcp:user", token=f"approve:{card}", text="Nora runs the design team.",
                                   at=now_ms(), principal="owner"))
    await Engine().pump_inbox()
    (entry,) = await store.history("structured", "people.nora_quist", 5)
    assert (entry["principal"], entry["card"], entry["provenance"]) == ("owner", card, "user_stated")


async def test_a_caller_that_cannot_decide_sees_no_other_callers(tmp_path):
    await _ledger(tmp_path)
    await principals.add("phone", ["read", "propose", "decide", "as-owner"])
    await _send(("phone", "mcp:agent:phone"), "add_task", text="buy milk")
    hr = principals.Principal("hr", frozenset({"read:people"}))
    out = await _as(hr, "changes")
    assert [(r["change"], r["who"], r["by"], "card_id" in r) for r in out["changes"]] == [("created", None, "agent", False)]
    assert "by_who" not in out["counts"] and "answers" not in out["counts"]
    (h,) = (await _as(hr, "who_is", name="Nora Quist"))["history"]
    assert (h["who"], h["by"], "card_id" in h) == (None, "agent", False)
    await store.upsert_structured(StructuredEntry(id="people.nora_quist", kind="people.nora_quist", subject="Nora Quist",
                                                  content="Nora runs design.", provenance=Provenance.USER_STATED),
                                  change_note="moved")
    assert "was" not in (await _as(hr, "who_is", name="Nora Quist"))["history"][0]     # the old value: decide only
    assert json.loads(await mcp_server.who_is("Nora Quist"))["history"][0]["was"] == "Nora runs the docs team."
    full = json.loads(await mcp_server.changes())
    phone = next(r for r in full["changes"] if r["entry"] == "buy milk")
    assert (phone["who"], phone["by"]) == ("phone", "owner")   # a device that writes as the owner reads owner


async def test_owner_filters_reach_closed_rows_and_the_prefix_is_exact(tmp_path):
    await _setup(tmp_path)
    await principals.add("writer", ["read", "propose"])
    await principals.add("ruth", ["read", "propose"])
    ctx = Context(conversation_id=bus.MAIN, now=now_ms())
    ctx.propose = Proposer(conversation_id=bus.MAIN, author="kip")
    cap = Captures(ctx, provenance=Provenance.USER_INSTRUCTED)
    await cap.add_task("agent job", owner="writer")                     # no person yet: the agent
    for kind in ("people.writer", "people.ruth_smith", "people.ruth_jones"):
        await store.upsert_structured(StructuredEntry(id=kind, kind=kind, subject="", content="a person",
                                                      provenance=Provenance.USER_STATED), change_note="seed")
    await cap.add_task("person job", owner="writer")
    await cap.add_task("call the vet", owner="Ruth")                    # two people fit: the name as given
    owners = {t.text: t.owner for t in await store.open_tasks()}
    assert owners == {"agent job": "principal:writer", "person job": "people.writer", "call the vet": "Ruth"}
    for t in await store.open_tasks():
        await store.complete_task(t.id)

    async def done(owner: str) -> set:
        return {r["text"] for r in json.loads(await mcp_server.tasks(status="done", owner=owner))["tasks"]}
    assert await done("principal:writer") == {"agent job"}
    assert await done("writer") == {"agent job", "person job"}
    assert await done("me") == set()


async def test_reads_says_who_read_what_for_the_owner_only(tmp_path):
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    coder = principals.Principal("coder", frozenset({"read", "propose"}))
    await _send(OWNER, "add_task", text="ship the release notes")
    (task,) = await store.open_tasks()
    for args in ({"name": "nora quist"}, {"name": "nora quist"}, {"task_id": task.id}):
        await _as(coder, "who_is" if "name" in args else "get_context", **args)   # each read is logged
    await _as(coder, "tasks")
    out = await _as(principals.OWNER, "reads")
    assert out["agents"] == [{"who": "coder", "reads": 4,
                              "top": {"entry": "nora quist", "count": 2}, "named": {"nora_quist": 2}}]
    # the commitment: asked for by id one time (get_context), and one time in the list of tasks()
    assert out["entries"] == [{"entry": "nora quist", "kind": None, "key": "nora quist", "count": 2},
                              {"entry": "ship the release notes", "kind": "tasks", "key": task.id, "count": 2, "served": 1}]
    assert out["served"] == {"coder": {f"tasks.{task.id}": 1}}
    assert out["since"].endswith("T00:00")
    assert (await _as(coder, "reads"))["outcome"] == "forbidden"         # an agent token: who read what is not its
    assert json.loads(await mcp_server.reads(since="2999-01-01"))["agents"] == []
    # `decide` with only some read rights: no entry of a kind it may not read, not even a name Ken does not hold
    boss = await _as(principals.Principal("boss", frozenset({"decide", "read:people"})), "reads")
    assert boss["entries"] == [] and "top" not in boss["agents"][0]
    assert "release notes" not in json.dumps(boss) and "nora" not in json.dumps(boss)


# ── the Ledger screens: who changed a record last, decisions, what a decision or a rule affects, reads ──

async def _ruled(tmp_path) -> str:
    """A project, a person and a rule from the owner; the coder proposes a decision that affects the project and
    the rule, owned by the person (a card), and the owner says yes. Returns the card id."""
    await _setup(tmp_path)
    await principals.add("coder", ["read", "propose"])
    for kind, name, note in (("project", "Launch", "The spring launch."), ("person", "Nora Quist", "Runs the docs."),
                             ("preference", "post format", "One hook, then up to 3 replies.")):
        await _send(OWNER, "remember", kind=kind, name=name, note=note)
    for card in await mcp_server.pending_cards():               # an owner write with no provenance may still ask
        await _send(OWNER, token=f"approve:{card['card_id']}")
    await _send(CODER, "remember", kind="decision", name="No video", note="Static images only. A video takes hours.",
                links=[{"kind": "project", "name": "Launch", "rel": "affects"},
                       {"kind": "preference", "name": "post format", "rel": "affects"},
                       {"kind": "person", "name": "Nora Quist", "rel": "owner"}])
    (card,) = [c["card_id"] for c in await mcp_server.pending_cards()]
    await _send(OWNER, token=f"approve:{card}")
    return card


async def test_a_decision_is_a_kind_that_names_what_it_affects_and_its_owner(tmp_path):
    await _ruled(tmp_path)
    w = json.loads(await mcp_server.world())
    (d,) = w["decisions"]
    assert (d["id"], d["name"], d["note"], d["owner"]) == ("decisions.no_video", "no video",
                                                         "Static images only. A video takes hours.", "nora quist")
    assert d["affects"] == [{"name": "post format", "kind": "preference"}, {"name": "launch", "kind": "project"}]
    assert (d["who"], d["by"]) == ("coder", "agent")             # the coder's write, through the owner's yes
    assert w["counts"]["decisions"] == 1 and w["preferences"][0]["affects"] == []
    assert {(r["name"], r["who"], r["by"]) for r in w["projects"] + w["people"]} == {
        ("launch", "owner", "owner"), ("nora quist", "owner", "owner")}
    out = json.loads(await mcp_server.who_is("no video"))       # any record kind, by name
    assert out["known"] and out["kind"] == "decision" and {lk["text"] for lk in out["links"]} == {
        "no video affects launch", "no video affects post format", "nora quist is the owner of no video"}
    assert json.loads(await mcp_server.who_is("launch", kind="decision"))["known"] is False   # that kind only
    assert json.loads(await mcp_server.who_is("post format", kind="preference"))["kind"] == "preference"
    from ken.contracts import orient
    assert orient("projects.launch", "people.nora", "affects") is None          # only a decision or a rule affects
    assert orient("projects.launch", "decisions.no_video", "affects") == ("decisions.no_video", "projects.launch", "affects")


async def test_a_caller_sees_only_the_decisions_and_links_it_may_read(tmp_path):
    await _ruled(tmp_path)
    people = await _as(principals.Principal("hr", frozenset({"read:people"})), "world")
    assert people["decisions"] == [] and people["preferences"] == [] and [p["name"] for p in people["people"]] == ["nora quist"]
    decisions = await _as(principals.Principal("ops", frozenset({"read:decisions"})), "world")
    (d,) = decisions["decisions"]
    assert d["affects"] == [] and "owner" not in d               # the project, the rule and the person are not its to read
    assert (d["who"], d["by"]) == (None, "agent")                # another caller's change: by, never who
    coder = await _as(principals.Principal("coder", frozenset({"read", "propose"})), "world")
    assert coder["decisions"][0]["who"] == "coder"               # its own change
    assert (await _as(principals.Principal("hr", frozenset({"read:people"})), "who_is", name="no video"))["known"] is False
    assert principals.valid_right("read:decisions") and principals.valid_right("propose:decisions")


async def test_reads_key_each_looked_up_name_as_ken_keys_the_record(tmp_path):
    await _setup(tmp_path)
    await principals.add("writer", ["read:preferences", "read:decisions"])
    writer = principals.Principal("writer", frozenset({"read:preferences", "read:decisions"}))
    await _as(writer, "world")                               # a world() read names no entry
    await _as(writer, "who_is", name="Post-Format")
    await _as(writer, "who_is", name="post format")
    (row,) = (await _as(principals.OWNER, "reads"))["agents"]
    assert row["reads"] == 3 and row["named"] == {"post_format": 2}
    assert "world" not in row and "kinds" not in row


# ── the records a list answer held: world() names no entry, but its caller read each record it got in full ──

async def _served() -> dict:
    """The read_served table: {(caller, record): how many answers held it}."""
    async with db.get_db() as c:
        rows = await (await c.execute("SELECT principal, record, n FROM read_served")).fetchall()
    return {(r["principal"], r["record"]): r["n"] for r in rows}


async def _launch_task(tmp_path) -> tuple[principals.Principal, str]:
    """_ruled, and one open commitment that names the project. Returns (the coder, the commitment's id)."""
    await _ruled(tmp_path)
    await _send(OWNER, "add_task", text="ship the Launch notes")
    (task,) = await store.open_tasks()
    return principals.Principal("coder", frozenset({"read", "propose"})), task.id


async def test_world_counts_each_record_it_holds_in_full_as_read(tmp_path):
    coder, tid = await _launch_task(tmp_path)
    await _send(OWNER, "remember", kind="preference", name="long rule", note="Write short sentences. " * 20)
    for card in await mcp_server.pending_cards():
        await _send(OWNER, token=f"approve:{card['card_id']}")
    async with db.get_db() as c:                             # a count from before the 90 days
        await c.execute("INSERT INTO read_served (principal, day, record, n) VALUES ('old', '2000-01-01', 'people.sam', 1)")
        await c.commit()
    for _ in range(2):
        w = await _as(coder, "world")
    assert next(r for r in w["preferences"] if r["name"] == "long rule")["note"].endswith(" …")   # clipped: not read
    await _as(principals.OWNER, "world")                     # the owner's own reads are not logged
    await _as(principals.OWNER, "tasks")
    got = ["decisions.no_video", "people.nora_quist", "preferences.post_format", "projects.launch", f"tasks.{tid}"]
    assert await _served() == {("coder", r): 2 for r in got}   # keys only, one count per answer; the old row went

    out = await _as(principals.OWNER, "reads")
    assert out["agents"] == [{"who": "coder", "reads": 2}]   # world() asks for no entry by name
    assert out["served"] == {"coder": {r: 2 for r in got}}
    assert {(e["entry"], e["kind"], e["key"], e["count"], e["served"]) for e in out["entries"]} == {
        ("no video", "decisions", "no video", 2, 2), ("nora quist", "people", "nora quist", 2, 2),
        ("post format", "preferences", "post format", 2, 2), ("launch", "projects", "launch", 2, 2),
        ("ship the Launch notes", "tasks", tid, 2, 2)}
    await _as(coder, "who_is", name="Post format")           # by name and in a list: one count in `entries`
    out = await _as(principals.OWNER, "reads")
    assert out["entries"][0] == {"entry": "post format", "kind": "preferences", "key": "post format", "count": 3, "served": 2}
    assert out["agents"][0]["named"] == {"post_format": 1} and out["served"]["coder"]["preferences.post_format"] == 2
    assert json.loads(await mcp_server.reads(since="2999-01-01"))["served"] == {}
    # `decide` with only some read rights: only the records of a kind it may read
    boss = await _as(principals.Principal("boss", frozenset({"decide", "read:people"})), "reads")
    assert boss["served"] == {"coder": {"people.nora_quist": 2}}
    assert [e["entry"] for e in boss["entries"]] == ["nora quist"]


async def test_a_row_the_budget_cut_is_not_counted_as_read(tmp_path):
    _, tid = await _launch_task(tmp_path)
    tok = mcp_server._SERVED.set(set())                      # as the tool guard does for a caller that is not the owner
    try:
        small = json.loads(await mcp_server.world(budget_chars=10))
        served = mcp_server._SERVED.get()
    finally:
        mcp_server._SERVED.reset(tok)
    (launch,), (nora,) = small["projects"], small["people"]
    assert small["truncated"] and "note" in launch and "tasks" not in launch and "note" not in nora
    # nora lost her note and launch its commitments; rules and decisions are never cut
    assert served == {"projects.launch", "preferences.post_format", "decisions.no_video"}
    assert f"tasks.{tid}" not in served


async def test_tasks_find_get_context_and_today_count_the_records_they_list(tmp_path):
    coder, tid = await _launch_task(tmp_path)
    await _as(coder, "tasks")
    assert await _served() == {("coder", f"tasks.{tid}"): 1}
    found = await _as(coder, "find", query="spring launch")
    assert "launch" in [b["name"] for b in found["beliefs"]] and [t["id"] for t in found["tasks"]] == [tid]
    served = await _served()
    assert (served[("coder", "projects.launch")], served[("coder", f"tasks.{tid}")]) == (1, 2)
    ctx = await _as(coder, "get_context", task_id=tid)       # the commitment is asked for by id; the project is related
    assert "launch" in [r["name"] for r in ctx["related"]]
    served = await _served()
    assert (served[("coder", "projects.launch")], served[("coder", f"tasks.{tid}")]) == (2, 2)
    phone, _ = await principals.add("phone", ["read:tasks"])
    app = mcp_server.http_app("owner-secret")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        for token in (phone, "owner-secret"):
            assert "ship the Launch notes" in (await c.get("/today", headers={"authorization": f"Bearer {token}"})).text
    assert {k: n for k, n in (await _served()).items() if k[0] != "coder"} == {("phone", f"tasks.{tid}"): 1}


async def test_an_agent_card_names_only_the_linked_records_it_may_read(tmp_path):
    await _setup(tmp_path)
    await _send(OWNER, "remember", kind="fact", name="Nora salary", note="A private fact.")
    await _send(OWNER, "remember", kind="person", name="Nora Quist", note="Runs docs.")
    await _send(OWNER, "remember", kind="project", name="Launch", note="The spring launch.")
    for c in await mcp_server.pending_cards():
        await _send(OWNER, token=f"approve:{c['card_id']}")
    rights = ["read:decisions", "read:projects", "propose:decisions", "propose:preferences"]
    await principals.add("ops", rights)
    ops = principals.Principal("ops", frozenset(rights))
    # affects: a fact and a person it may not read, a project it may
    await _send(("ops", "mcp:agent:ops"), "remember", kind="decision", name="d1", note="x",
                links=[{"kind": "fact", "name": "nora salary", "rel": "affects"},
                       {"kind": "person", "name": "Nora Quist", "rel": "affects"},
                       {"kind": "project", "name": "Launch", "rel": "affects"}])
    # member: a rel the pair does not fit is still resolved, so it must not leak either
    await _send(("ops", "mcp:agent:ops"), "remember", kind="preference", name="p1", note="y",
                links=[{"kind": "fact", "name": "nora salary", "rel": "member"}])
    cards = await _as(ops, "pending")
    assert [c["links"] for c in cards] == [[{"rel": "affects", "name": "launch"}], []]
    assert "nora" not in json.dumps(cards).lower()
    # the owner still sees every link on the same cards
    assert len([lk for c in await mcp_server.pending_cards() for lk in c["links"]]) == 4


async def test_who_is_with_an_unknown_kind_is_an_error(tmp_path):
    await _ruled(tmp_path)
    out = json.loads(await mcp_server.who_is("Launch", kind="commitment"))
    assert "unknown kind" in out["error"] and "known" not in out
    assert json.loads(await mcp_server.who_is("post format", kind="preference"))["known"] is True


async def test_kip_does_not_write_an_affects_link_yet(tmp_path):
    from ken.agents.assistant import KIP_RELS
    await _setup(tmp_path)
    links, notes = await Captures(None, rels=KIP_RELS)._resolve_links(
        [{"kind": "project", "name": "Launch", "rel": "affects"}])
    assert links == [] and "dropped" in notes[0] and "affects" not in notes[0]


async def test_a_date_only_deadline_is_due_all_that_day_and_reads_as_a_date(tmp_path):
    from datetime import datetime, timedelta
    await _setup(tmp_path)
    today = datetime.now().strftime("%Y-%m-%d")
    await _send(OWNER, "add_task", text="ship it", deadline=today)
    (t,) = await store.open_tasks()
    assert datetime.fromtimestamp(t.deadline / 1000).hour == 9     # a date alone is stored at 09:00
    late = datetime.now().replace(hour=21, minute=0, second=0, microsecond=0)
    (row,) = json.loads(await mcp_server.tasks(now=int(late.timestamp() * 1000)))["tasks"]
    assert row["deadline"] == today and row["lane"] == "today"      # not overdue from 09:00
    tomorrow = int((late + timedelta(days=1)).timestamp() * 1000)
    assert json.loads(await mcp_server.tasks(now=tomorrow))["tasks"][0]["lane"] == "overdue"
    at = datetime.now().replace(hour=9, minute=30, second=0, microsecond=0)
    timed = int(at.timestamp() * 1000)
    assert mcp_server._deadline(timed) == at.strftime("%Y-%m-%dT09:30") and not mcp_server._date_only(timed)


async def test_all_commitments_say_who_changed_each_last(tmp_path):
    await _ledger(tmp_path)                                   # the owner adds it, then marks it done
    await _send(CODER, "add_task", text="draft the post")
    for c in await mcp_server.pending_cards():               # an agent's commitment goes through a card
        await _send(OWNER, token=f"approve:{c['card_id']}")
    rows = {r["text"]: r for r in (await _as(principals.OWNER, "tasks", status="all"))["tasks"]}
    assert (rows["ship the release notes"]["who"], rows["ship the release notes"]["by"]) == ("owner", "owner")
    assert (rows["draft the post"]["who"], rows["draft the post"]["by"]) == ("coder", "agent")
    reader = principals.Principal("reader", frozenset({"read"}))       # may not decide: other principals hidden
    rows = {r["text"]: r for r in (await _as(reader, "tasks", status="all"))["tasks"]}
    assert (rows["draft the post"]["who"], rows["draft the post"]["by"]) == (None, "agent")
    assert "who" not in (await _as(principals.OWNER, "tasks"))["tasks"][0]          # the open view is unchanged
