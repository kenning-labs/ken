"""`ken hook`: Claude Code hooks in one opted-in project, and the sync runner they start.

No real Claude Code: a fake `claude` on PATH records how it was called and answers as `claude -p` does.
"""
import asyncio
import json
import os
from pathlib import Path

import pytest

from ken import db, hook
from ken.contracts import ActionKind
from ken.engine import Engine

SID = "6f1c2a0e-1111-4222-8333-444455556666"


def _settings(folder: Path) -> dict:
    return json.loads((folder / ".claude" / "settings.json").read_text())


# ── install ──────────────────────────────────────────────────────────────────────────

def test_install_writes_the_hooks_into_one_project_and_keeps_the_rest(tmp_path):
    proj = tmp_path / "proj"
    (proj / ".claude").mkdir(parents=True)
    (proj / ".claude" / "settings.json").write_text(json.dumps({
        "permissions": {"allow": ["Bash(ls)"]},
        "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "say done"}]}]}}))
    hook.install(str(proj))
    hook.install(str(proj))                                      # twice: no second entry
    s = _settings(proj)
    assert s["permissions"] == {"allow": ["Bash(ls)"]}
    stop = [h["command"] for e in s["hooks"]["Stop"] for h in e["hooks"]]
    assert stop[0] == "say done" and len(stop) == 2 and stop[1].endswith(" hook stop")
    assert next(h["command"] for e in s["hooks"]["PreCompact"] for h in e["hooks"]).endswith(" hook precompact")
    hook.uninstall(str(proj))
    assert _settings(proj) == {"permissions": {"allow": ["Bash(ls)"]},
                               "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "say done"}]}]}}


def test_install_refuses_no_folder_the_home_folder_and_bad_json(tmp_path, monkeypatch):
    for bad in ("", str(tmp_path / "missing")):
        with pytest.raises(ValueError):
            hook.install(bad)
    monkeypatch.setenv("HOME", str(tmp_path))
    with pytest.raises(ValueError, match="global"):
        hook.install(str(tmp_path))
    proj = tmp_path / "p"
    (proj / ".claude").mkdir(parents=True)
    (proj / ".claude" / "settings.json").write_text("{not json")
    with pytest.raises(ValueError, match="not valid JSON"):
        hook.install(str(proj))
    assert (proj / ".claude" / "settings.json").read_text() == "{not json"      # never clobbered
    assert hook.main("install", "") == 1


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


# ── the sync ─────────────────────────────────────────────────────────────────────────

def _fake_claude(tmp_path, monkeypatch, report="The user will send the TUI draft to Mira by Friday."):
    bin_dir, calls = tmp_path / "bin", tmp_path / "calls.jsonl"
    bin_dir.mkdir()
    fake = bin_dir / "claude"
    fake.write_text(f"""#!/usr/bin/env python3
import json, os, sys
prompt = sys.stdin.read()
with open({str(calls)!r}, "a") as f:
    f.write(json.dumps({{"argv": sys.argv[1:], "cwd": os.getcwd(), "sync": os.environ.get("KEN_SYNC"), "prompt": prompt}}) + "\\n")
if "--json-schema" in sys.argv:
    print(json.dumps({{"result": "", "structured_output": {{"answers": [{{"card_id": "c1", "answer": "same"}}]}}}}))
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
    assert answered == [("c1", "same")] and "2 question(s), answered: collapsed" in line


def test_the_waiter_syncs_an_idle_session_once_then_stops(tmp_path, monkeypatch):
    monkeypatch.setenv("KEN_HOME", str(tmp_path))
    m = 60_000
    hook.save(SID, {"cwd": "/work/proj", "last_turn": 10 * m, "last_sync": 10 * m, "waiter": os.getpid()})
    clock = iter([20 * m, 20 * m, 41 * m, 41 * m, 41 * m])       # 10 min idle: wait; 31 min idle: sync, then stop
    monkeypatch.setattr(hook, "_now", lambda: next(clock))
    monkeypatch.setattr(hook, "CHECK_S", 0)
    synced = []

    def sync(sid):
        synced.append(sid)
        hook.save(sid, {**hook.load(sid), "synced_turn": 10 * m, "last_sync": 41 * m})
    monkeypatch.setattr(hook, "sync", sync)
    hook.wait(SID)
    assert synced == [SID]
    # a newer waiter took over: this one stops at once
    hook.save(SID, {**hook.load(SID), "last_turn": 50 * m, "waiter": 1})
    hook.wait(SID)
    assert synced == [SID]
