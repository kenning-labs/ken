"""`ken hook`: Claude Code hooks in one opted-in project, and the sync runner they start.

No real Claude Code: a fake `claude` on PATH records how it was called and answers as `claude -p` does.
"""
import asyncio
import io
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

from ken import db, hook, mcp_server
from ken.consent import judge as _judge
from ken.contracts import ActionKind, Evidence, Provenance, StructuredEntry
from ken.engine import Engine
from ken.memory import store

SID = "6f1c2a0e-1111-4222-8333-444455556666"


def _settings(folder: Path, name: str = "settings.local.json") -> dict:
    return json.loads((folder / ".claude" / name).read_text())


SAY = {"type": "command", "command": "say done"}


# ── install ──────────────────────────────────────────────────────────────────────────

def test_install_writes_the_hooks_into_one_projects_local_settings_and_keeps_the_rest(tmp_path):
    proj = tmp_path / "proj"
    (proj / ".claude").mkdir(parents=True)
    local, shared = proj / ".claude" / "settings.local.json", proj / ".claude" / "settings.json"
    local.write_text(json.dumps({"permissions": {"allow": ["Bash(ls)"]}, "hooks": {"Stop": [{"hooks": [SAY]}]}}))
    local.chmod(0o640)
    shared.write_text('{"model": "opus"}')
    hook.install(str(proj))
    hook.install(str(proj))                                      # twice: no second entry
    s = _settings(proj)
    assert s["permissions"] == {"allow": ["Bash(ls)"]} and local.stat().st_mode & 0o777 == 0o640
    stop = [h["command"] for e in s["hooks"]["Stop"] for h in e["hooks"]]
    assert stop[0] == "say done" and len(stop) == 2 and stop[1].endswith(" hook stop")
    assert next(h["command"] for e in s["hooks"]["PreCompact"] for h in e["hooks"]).endswith(" hook precompact")
    assert shared.read_text() == '{"model": "opus"}'              # the file a repo commits: not touched
    assert not list((proj / ".claude").glob(".*"))               # no temp file left
    hook.uninstall(str(proj))
    assert _settings(proj) == {"permissions": {"allow": ["Bash(ls)"]}, "hooks": {"Stop": [{"hooks": [SAY]}]}}


def test_an_owner_hook_in_the_same_entry_as_a_ken_hook_stays(tmp_path):
    proj = tmp_path / "proj"
    (proj / ".claude").mkdir(parents=True)
    ken = {"type": "command", "command": "/old/bin/ken hook stop"}
    mine = {"type": "command", "command": "my-ken hook stop"}      # the owner's own, not Ken's
    shared = {"matcher": "", "hooks": [SAY, mine, ken]}
    for name in ("settings.local.json", "settings.json"):         # an older install, or a hand edit, in either
        (proj / ".claude" / name).write_text(json.dumps({"hooks": {"Stop": [shared]}}))
    hook.install(str(proj))
    stop = _settings(proj)["hooks"]["Stop"]
    assert stop[0] == {"matcher": "", "hooks": [SAY, mine]} and stop[1]["hooks"][0]["command"].endswith(" hook stop")
    assert "/old/bin/ken" not in json.dumps(stop) and len(stop) == 2
    assert "hook uninstall" not in hook.uninstall(str(proj))
    for name in ("settings.local.json", "settings.json"):
        assert _settings(proj, name) == {"hooks": {"Stop": [{"matcher": "", "hooks": [SAY, mine]}]}}
    assert hook.uninstall(str(proj)).startswith("No Ken hooks")   # nothing left: no write


def test_install_refuses_no_folder_the_home_folder_and_bad_settings(tmp_path, monkeypatch):
    for bad in ("", str(tmp_path / "missing")):
        with pytest.raises(ValueError):
            hook.install(bad)
    monkeypatch.setenv("HOME", str(tmp_path))
    with pytest.raises(ValueError, match="global"):
        hook.install(str(tmp_path))
    proj = tmp_path / "p"
    (proj / ".claude").mkdir(parents=True)
    local = proj / ".claude" / "settings.local.json"
    for text, why in (("{not json", "not valid JSON"), ("[]", "shape"), ('{"hooks": []}', "shape"),
                      ('{"hooks": {"Stop": {"hooks": []}}}', "shape")):
        local.write_text(text)
        with pytest.raises(ValueError, match=why):
            hook.install(str(proj))
        assert local.read_text() == text                          # never clobbered
        assert hook.main("install", str(proj)) == 1               # a clear refusal, no traceback
    # uninstall reads both files before it writes one
    (proj / ".claude" / "settings.json").write_text(json.dumps({"hooks": {"Stop": [{"hooks": [
        {"type": "command", "command": "ken hook stop"}]}]}}))
    with pytest.raises(ValueError, match="shape"):
        hook.uninstall(str(proj))
    assert "ken hook stop" in (proj / ".claude" / "settings.json").read_text()
    out = subprocess.run([sys.executable, "-m", "ken", "hook", "install", ""], capture_output=True, text=True,
                         check=False)                             # what the runner spawns runs as `python -m ken`
    assert out.returncode == 1 and "give the project folder" in out.stderr


# ── the timer ────────────────────────────────────────────────────────────────────────

def test_a_sync_is_due_after_idle_or_a_busy_hour_and_never_with_nothing_new():
    m = 60_000
    assert not hook.due({"last_turn": 10 * m, "synced_turn": 10 * m, "last_sync": 0}, 100 * m)   # nothing new
    assert not hook.due({"last_turn": 10 * m, "last_sync": 5 * m}, 39 * m)                        # 29 min idle
    assert hook.due({"last_turn": 10 * m, "last_sync": 5 * m}, 40 * m)                            # 30 min idle
    assert hook.due({"last_turn": 64 * m, "last_sync": 5 * m}, 65 * m)                            # busy for an hour


def test_the_stop_hook_only_moves_the_timer_and_starts_one_waiter(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))
    spawned = []
    monkeypatch.setattr(hook, "_spawn", lambda *a: spawned.append(a) or os.getpid())
    monkeypatch.setattr(hook, "_alive", lambda pid: pid == os.getpid())
    hook.on_event("stop", {"session_id": SID, "cwd": "/work/proj"})
    hook.on_event("stop", {"session_id": SID, "cwd": "/work/proj"})      # the waiter (this pid) is alive: no second
    assert spawned == [("wait", SID)]
    st = hook.load(SID)
    assert st["cwd"] == "/work/proj" and st["last_turn"] >= st["last_sync"] and st["waiter"] == os.getpid()
    hook.on_event("precompact", {"session_id": SID, "cwd": "/work/proj"})
    assert spawned[-1] == ("sync", SID)
    # the fork's own hooks, and a payload with no session, do nothing
    monkeypatch.setenv("KEN_SYNC", "1")
    hook.on_event("stop", {"session_id": "7f1c2a0e-1111-4222-8333-444455556666", "cwd": "/x"})
    monkeypatch.delenv("KEN_SYNC")
    hook.on_event("stop", {"cwd": "/x"})
    assert sorted(p.name for p in (tmp_path / "hooks").glob("*.json")) == [f"{SID}.json"]


def test_a_waiter_is_a_live_process_whose_command_is_hook_wait():
    import subprocess as sp
    waiter = sp.Popen([sys.executable, "-c", "import time; time.sleep(30)", "hook", "wait", SID])
    try:
        assert hook._alive(waiter.pid)
        assert not hook._alive(os.getpid())                      # a live pid that is not a waiter (pid reuse)
    finally:
        waiter.kill()
        waiter.wait()
    assert not hook._alive(waiter.pid) and not hook._alive(None) and not hook._alive("x")


def test_a_spawn_that_fails_keeps_the_turn(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))

    def fails(*a):
        raise OSError("no more processes")
    monkeypatch.setattr(hook, "_spawn", fails)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps({"session_id": SID, "cwd": "/work/proj"})))
    assert hook.main("stop") == 0                                 # a hook never blocks the session
    st = hook.load(SID)
    assert st["cwd"] == "/work/proj" and st["last_turn"] > 0 and "waiter" not in st


def test_a_session_resumed_after_a_pause_gets_the_idle_rule_not_the_busy_one(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))
    monkeypatch.setattr(hook, "_spawn", lambda *a: os.getpid())
    m, clock = 60_000, {"now": 10 * 60_000}
    monkeypatch.setattr(hook, "_now", lambda: clock["now"])
    hook.on_event("stop", {"session_id": SID, "cwd": "/work/proj"})
    hook.save(SID, {**hook.load(SID), "synced_turn": 10 * m, "last_sync": 40 * m})   # the idle sync ran
    clock["now"] = 300 * m                                        # hours later, the session goes on
    hook.on_event("stop", {"session_id": SID, "cwd": "/work/proj"})
    st = hook.load(SID)
    assert st["last_sync"] == 300 * m
    assert not hook.due(st, 301 * m)                              # not one minute later
    assert hook.due(st, 330 * m)                                  # after 30 idle minutes
    clock["now"] = 310 * m                                        # a busy turn keeps the busy clock
    hook.on_event("stop", {"session_id": SID, "cwd": "/work/proj"})
    assert hook.load(SID)["last_sync"] == 300 * m and hook.due(hook.load(SID), 360 * m)


def test_the_runner_is_spawned_on_this_python_so_its_pid_is_the_waiter(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))
    hook._state_path(SID)
    argv = []

    class Popen:
        pid = 4242

        def __init__(self, args, **kw):
            argv.append((args, kw["start_new_session"]))
    monkeypatch.setattr(hook.subprocess, "Popen", Popen)
    assert hook._spawn("wait", SID) == 4242
    assert argv == [([sys.executable, "-m", "ken", "hook", "wait", SID], True)]


# ── the sync ─────────────────────────────────────────────────────────────────────────

def _fake_claude(tmp_path, monkeypatch, report="The user will send the TUI draft to Mira by Friday.", ask_fails=False,
                 unknown=False):
    bin_dir, calls = tmp_path / "bin", tmp_path / "calls.jsonl"
    bin_dir.mkdir()
    fake = bin_dir / "claude"
    fake.write_text(f"""#!/usr/bin/env python3
import json, os, sys
prompt = sys.stdin.read()
with open({str(calls)!r}, "a") as f:
    f.write(json.dumps({{"argv": sys.argv[1:], "cwd": os.getcwd(), "sync": os.environ.get("KEN_SYNC"), "prompt": prompt}}) + "\\n")
if "--json-schema" in sys.argv and {unknown!r}:          # `unknown` for each card the prompt asks about
    import re
    print(json.dumps({{"result": "", "structured_output": {{"answers": [
        {{"card_id": c, "answer": "unknown"}} for c in re.findall(r"- card (\\S+):", prompt)]}}}}))
elif "--json-schema" in sys.argv:
    if {ask_fails!r}:
        print(json.dumps({{"is_error": True, "result": "rate limited"}}))
        sys.exit(1)
    print(json.dumps({{"result": "", "structured_output": {{"answers": [
        {{"card_id": "c1", "answer": "same"}}, {{"card_id": "c2", "answer": "same"}}, {{"card_id": "c9", "answer": "unknown"}}]}}}}))
else:
    print(json.dumps({{"result": {report!r}, "session_id": "fork"}}))
""")
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
    return lambda: [json.loads(ln) for ln in calls.read_text().splitlines()]


def _ready(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))
    db.configure(str(tmp_path / "ken.db"))
    proj = tmp_path / "proj"
    proj.mkdir()
    hook.save(SID, {"cwd": str(proj), "last_turn": 2, "last_sync": 1})
    return proj


async def test_a_sync_forks_the_session_and_tells_ken_with_the_project_as_source(tmp_path, monkeypatch):
    proj = _ready(tmp_path, monkeypatch)
    calls = _fake_claude(tmp_path, monkeypatch)
    await db.init_db()
    eng = Engine()
    done = asyncio.Event()

    async def pump():
        while not done.is_set():
            await eng.pump_inbox()
            await asyncio.sleep(0.05)
    pumping = asyncio.create_task(pump())
    try:
        line = await asyncio.to_thread(hook.sync, SID)
    finally:
        done.set()
        await pumping
    (call,) = calls()
    a = call["argv"]
    assert a[:6] == ["-p", "--resume", SID, "--fork-session", "--no-session-persistence", "--tools"] and a[6] == ""
    assert "--strict-mcp-config" in a and call["sync"] == "1" and Path(call["cwd"]).resolve() == proj.resolve()
    assert "not from the user" in call["prompt"] and "Do not include code" in call["prompt"]
    # Ken got the agent's report, with the project as its source (no model here: not processed)
    async with db.get_db() as c:
        row = await (await c.execute("SELECT kind, text, meta FROM inbox")).fetchone()
    assert row["kind"] == ActionKind.MESSAGE.value
    assert row["text"] == "(via claude-code:proj) The user will send the TUI draft to Mira by Friday."
    assert json.loads(row["meta"])["source"] == "claude-code:proj" and line.startswith("no_model")
    st = hook.load(SID)
    assert st["synced_turn"] == 2 and st["report"].startswith("The user will send")
    assert hook.sync(SID) == "nothing new" and len(calls()) == 1          # no new turn: no fork


def test_nothing_new_tells_ken_nothing_and_questions_go_back_to_a_fork(tmp_path, monkeypatch):
    _ready(tmp_path, monkeypatch)
    calls = _fake_claude(tmp_path, monkeypatch, report="NOTHING")
    told = []

    async def tell(text, source):
        told.append((text, source))
        return {"outcome": "pending", "cards": ["c1"], "questions": [
            {"card_id": "c1", "question": "Is “Mira” the same person as “Mira Osei”?",
             "answers": ["same", "different", "unknown"]},
            {"card_id": "c2", "question": "Which is true now?", "answers": ["new", "old", "unknown"]}]}
    answered = []

    async def clarify(card_id, answer):
        answered.append((card_id, answer))
        return {"outcome": "collapsed"}
    monkeypatch.setattr(hook, "_tell", tell)
    monkeypatch.setattr(hook, "_clarify", clarify)
    assert hook.sync(SID) == "nothing new" and told == []
    hook.save(SID, {**hook.load(SID), "last_turn": 5})
    fake = tmp_path / "bin" / "claude"
    fake.write_text(fake.read_text().replace("'NOTHING'", "'Mira reviewed the TUI layout.'"))
    line = hook.sync(SID)
    assert told == [("Mira reviewed the TUI layout.", "claude-code:proj")]
    ask = calls()[-1]
    assert "--json-schema" in ask["argv"] and "card c1: Is “Mira”" in ask["prompt"]
    assert "Your report was:\nMira reviewed the TUI layout." in ask["prompt"]
    schema = json.loads(ask["argv"][ask["argv"].index("--json-schema") + 1])
    assert [(o["properties"]["card_id"]["enum"], o["properties"]["answer"]["enum"])
            for o in schema["properties"]["answers"]["items"]["anyOf"]] == [
        (["c1"], ["same", "different", "unknown"]), (["c2"], ["new", "old", "unknown"])]
    # c2 "same" is not an answer that card offers, and c9 was never asked: both are dropped
    assert answered == [("c1", "same")] and "2 question(s), answered: collapsed" in line


def test_a_failed_ask_back_never_sends_the_report_twice(tmp_path, monkeypatch):
    _ready(tmp_path, monkeypatch)
    _fake_claude(tmp_path, monkeypatch, report="Mira reviewed the TUI layout.", ask_fails=True)
    told = []

    async def tell(text, source):
        told.append(text)
        return {"outcome": "pending", "cards": ["c1"], "questions": [
            {"card_id": "c1", "question": "Is “Mira” the same person as “Mira Osei”?",
             "answers": ["same", "different", "unknown"]}]}
    monkeypatch.setattr(hook, "_tell", tell)
    line = hook.sync(SID)
    assert "1 question(s) not answered" in line and "rate limited" in line
    st = hook.load(SID)
    assert st["synced_turn"] == 2 and st["report"] == "Mira reviewed the TUI layout." and "retry_at" not in st
    assert hook.sync(SID) == "nothing new" and told == ["Mira reviewed the TUI layout."]


async def test_a_report_that_holds_a_secret_is_refused_and_nothing_is_stored(tmp_path, monkeypatch):
    _ready(tmp_path, monkeypatch)
    _fake_claude(tmp_path, monkeypatch, report="The staging box now uses DB_PASSWORD=" + "hunter2 for the app.")
    line = await asyncio.to_thread(hook.sync, SID)               # no engine runs: the refusal comes first
    assert line.startswith("secret_blocked")
    async with db.get_db() as c:
        assert (await (await c.execute("SELECT COUNT(*) FROM inbox")).fetchone())[0] == 0
    st = hook.load(SID)
    assert st["synced_turn"] == 2 and "report" not in st          # never sent back to a fork as "Ken has this"


def test_the_waiter_syncs_an_idle_session_once_then_stops(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))
    m = 60_000
    hook.save(SID, {"cwd": "/work/proj", "last_turn": 10 * m, "last_sync": 10 * m, "waiter": os.getpid()})
    times = [20 * m, 20 * m]                                     # 10 min idle: wait; then 31 min idle: sync, stop
    monkeypatch.setattr(hook, "_now", lambda: times.pop(0) if times else 41 * m)
    monkeypatch.setattr(hook, "CHECK_S", 0)
    synced = []

    def sync(sid):
        synced.append(sid)
        hook.save(sid, {**hook.load(sid), "synced_turn": 10 * m, "last_sync": 41 * m})
    monkeypatch.setattr(hook, "sync", sync)
    hook.wait(SID)
    assert synced == [SID] and "waiter" not in hook.load(SID)    # a stopped waiter leaves no pid behind
    # a newer waiter took over: this one stops at once, and leaves that waiter's pid
    hook.save(SID, {**hook.load(SID), "last_turn": 50 * m, "waiter": 1})
    hook.wait(SID)
    assert synced == [SID] and hook.load(SID)["waiter"] == 1


def test_a_failed_sync_in_the_waiter_backs_off_and_keeps_the_error(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))
    m = 60_000
    hook.save(SID, {"cwd": "/work/proj", "last_turn": 10 * m, "last_sync": 10 * m, "waiter": os.getpid()})
    monkeypatch.setattr(hook, "_now", lambda: 41 * m)
    monkeypatch.setattr(hook, "CHECK_S", 0)
    forks = []

    def fork(*a, **kw):
        forks.append(a)
        raise RuntimeError("the fork failed (exit 1): not logged in")
    monkeypatch.setattr(hook, "_fork", fork)
    hook.wait(SID)                                                # no traceback: the waiter stops
    st = hook.load(SID)
    assert len(forks) == 1 and st["retry_at"] == 41 * m + hook.BUSY_MS and "not logged in" in st["error"]
    assert "synced_turn" not in st and "waiter" not in st
    # the next turn starts a new waiter, but no fork runs until the back-off ends
    assert not hook.due({**st, "last_turn": 42 * m}, 80 * m)
    assert hook.due({**st, "last_turn": 42 * m}, 101 * m)


class Reporter:
    """The reconciler's model: the report names a person Ken may already hold."""
    async def complete(self, system, messages, *, tools=None, **kw):
        await {t.name: t for t in tools or []}["remember_person"].fn(name="Mira", note="reviewed the TUI layout")
        return "noted"


async def test_the_ask_back_runs_through_the_real_tell(tmp_path, monkeypatch):
    """No mock of tell: Ken's engine holds the identity card for this caller, tell hands back its question, a
    second fork answers it, and clarify shows the card to the owner."""
    _ready(tmp_path, monkeypatch)
    calls = _fake_claude(tmp_path, monkeypatch, report="Mira reviewed the TUI layout.", unknown=True)
    await db.init_db()
    await store.upsert_structured(StructuredEntry(id="people.mira_osei", kind="people.mira_osei", subject="Mira Osei",
                                                  content="designer", evidence=[Evidence(ref="m0", source="user")],
                                                  provenance=Provenance.USER_STATED, updated_at=1), change_note="t")
    eng = Engine()
    eng.llm = Reporter()

    async def keep(proposal, *, message, existing):
        return _judge.keep()
    eng.judge = keep
    done = asyncio.Event()

    async def pump():
        while not done.is_set():
            await eng.pump_inbox()
            await asyncio.sleep(0.05)
    pumping = asyncio.create_task(pump())
    try:
        line = await asyncio.to_thread(hook.sync, SID)
    finally:
        done.set()
        await pumping
    ask = calls()[-1]
    (card_id,) = re.findall(r"- card (\S+):", ask["prompt"])
    assert "Is “Mira” the same person as “Mira Osei”?" in ask["prompt"] and "1 question(s), answered: released" in line
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == [card_id]   # the owner's card now

