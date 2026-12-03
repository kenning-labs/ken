"""pending is scoped like events(answers=true): an agent token sees only the cards its own writes raised.
And the Inbox's readable view never doubles a task name the model wrote after its id."""
import json

from ken import db, dream, mcp_server
from ken.contracts import Provenance, StructuredEntry
from ken.memory import store

from .test_card_answers import _raise
from .test_dream_readable import _one_ask


async def test_pending_shows_an_agent_only_the_cards_it_raised(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    (tmp_path / "config.yaml").write_text("http:\n  agent_tokens: {commitments: t1, other: t2}\n")   # two agent tokens
    mine = await _raise("people.nina", "act-agent", "mcp:agent:commitments")
    other = await _raise("projects.launch", "act-user", "mcp:user")
    srv = mcp_server.build_server()

    async def pending_as(caller):
        tok = mcp_server._CALLER.set(caller)
        try:
            return json.dumps(await srv.call_tool("pending", {}), default=str)
        finally:
            mcp_server._CALLER.reset(tok)
    agent = await pending_as("mcp:agent:commitments")
    assert mine in agent and other not in agent
    assert mine not in await pending_as("mcp:agent:other")
    assert "forbidden" in await pending_as("mcp:agent:nobody")         # no principal behind it: no rights
    user = await pending_as("mcp:user")                                 # the user sees every card
    assert mine in user and other in user


async def test_pending_says_who_raised_each_card(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    agent = await _raise("people.nina", "act-agent", "mcp:agent:writer")
    owner = await _raise("projects.launch", "act-user", "mcp:user")
    ken = await _raise("facts.rent", "act-none", "")                   # no caller behind it: Ken itself
    who = {c["card_id"]: c["who"] for c in await mcp_server.pending_cards()}
    assert who == {agent: "writer", owner: "owner", ken: None}


async def test_pending_shows_the_value_a_yes_would_change(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await store.upsert_structured(StructuredEntry(id="e1", kind="projects.launch", subject="launch",
                                                  content="Ship in May.", provenance=Provenance.USER_STATED), change_note="")
    change = await _raise("projects.launch", "act-change", "mcp:agent:writer")
    new = await _raise("people.nina", "act-new", "mcp:agent:writer")
    current = {c["card_id"]: c["current"] for c in await mcp_server.pending_cards()}
    assert current == {change: "Ship in May.", new: None}
    tok = mcp_server._READABLE.set(frozenset({"tasks"}))                # a caller that may not read projects
    try:
        assert {c["card_id"]: c["current"] for c in await mcp_server.pending_cards()}[change] is None
    finally:
        mcp_server._READABLE.reset(tok)


async def test_an_id_right_before_its_name_is_dropped_not_doubled(tmp_path):
    tid, item = await _one_ask(tmp_path)
    # a prefix with a letter in it: an all-digit token is never an id, and ~2% of ids start with 8 digits
    short = next(tid[:n] for n in range(8, len(tid) + 1) if any(c in "abcdef" for c in tid[:n]))
    item["evidence"] = [f'Task {tid} "book the consulate appointment": status open',
                        f"{short}: “book the consulate appointment” is open"]
    out = await dream.readable(item)
    assert out["evidence"] == ['"book the consulate appointment": status open', "“book the consulate appointment” is open"]
