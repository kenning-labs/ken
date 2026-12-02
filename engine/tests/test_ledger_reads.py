"""The reads for the ledger screens: changes() (what changed, who changed it), an entry's history in
who_is, agents as commitment owners with an owner filter, and a token's last-used time."""
import json

import httpx

from ken import db, mcp_server, principals
from ken.agents.base import Context
from ken.capabilities import Proposer
from ken.captures import Captures
from ken.contracts import Action, ActionKind, Provenance, StructuredEntry
from ken.conversation import bus
from ken.engine import Engine
from ken.memory import store
from ken.util import new_id, now_ms

OWNER = ("owner", "mcp:user")
CODER = ("coder", "mcp:agent:coder")


async def _setup(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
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
    assert answered["answer"] == "yes" and answered["raised_by"] == "coder"
    assert out["counts"] == {"by_kind": {"tasks": 2, "people": 2}, "by_who": {"owner": 3, "coder": 1}}
    assert out["since"].endswith("T00:00") and "more" not in out
    assert json.loads(await mcp_server.changes(since="2999-01-01"))["changes"] == []
    assert "error" in json.loads(await mcp_server.changes(since="yesterday-ish"))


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
    await store.upsert_structured(StructuredEntry(id="facts.office", kind="facts.office", subject="", content="Leeds",
                                                  provenance=Provenance.USER_STATED), change_note="seed")
    async with db.get_db() as c:                                # a changelog entry written before `who` was kept
        await c.execute("INSERT INTO structured (id, kind, subject, content, provenance, changelog, updated_at) "
                        "VALUES ('projects.x', 'projects.x', '', 'x', 'user_stated', json_array(json_object("
                        "'at', ?, 'by', 'user_stated', 'note', 'old')), ?)", (now_ms(), now_ms()))
        await c.commit()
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

    async def used() -> dict:
        return {p["id"]: (p["last_used_at"], [t["last_used_at"] for t in p["tokens"]]) for p in await principals.listing()}
    assert await used() == {"coder": (None, [None]), "grok": (None, [None])}
    clock = [1_000_000]
    monkeypatch.setattr(principals, "now_ms", lambda: clock[0])
    assert (await principals.by_token(token)).id == "coder"
    clock[0] += 30_000                                       # within the minute: no second write
    await principals.by_token(token)
    assert await used() == {"coder": (1_000_000, [1_000_000]), "grok": (None, [None])}
    clock[0] += 31_000
    await principals.by_token(token)
    assert (await used())["coder"] == (1_061_000, [1_061_000])
    assert await principals.by_token(other + "x") is None    # a failed auth stamps nothing
    assert (await used())["grok"] == (None, [None])
    monkeypatch.undo()
    app = mcp_server.http_app("owner-secret")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        assert (await c.get("/today", headers={"authorization": f"Bearer {other}"})).status_code == 403
        listed = (await c.get("/tokens", headers={"authorization": "Bearer owner-secret"})).json()["principals"]
    grok = next(p for p in listed if p["id"] == "grok")       # authenticated, then refused for its rights: still used
    assert grok["last_used_at"] and grok["tokens"][0]["last_used_at"] == grok["last_used_at"]
