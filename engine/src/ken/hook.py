"""Claude Code hooks that keep Ken current: `ken hook install <folder>`, and the sync runner they start.

Only in a project folder the owner opts in: the hooks go into `<folder>/.claude/settings.json`, never into a
global settings file. The agent writes the report; Ken never reads the session log, a tool's output or a file.

- The Stop hook (after each turn) only resets a local timer: `KEN_HOME/hooks/<session>.json`, and it starts one
  waiter for the session when none runs.
- The waiter syncs after IDLE_MS with no turn, or after BUSY_MS since the last sync in a session that keeps
  working. It stops after an idle sync.
- The PreCompact hook syncs at once, before Claude Code compacts the session.
- A sync forks the session headless: `claude -p --resume <id> --fork-session --no-session-persistence`, with no
  tools and no MCP servers. The owner's open session gets no turn, and the fork leaves no session file. The fork
  answers with a short report, and the runner sends it to Ken with `tell(source="claude-code:<project>")`. When
  Ken asks back (`questions`), a second fork answers them, and the runner sends each answer with `clarify`.

The runner reaches Ken as `ken decide` does: the Ken home on this machine (KEN_HOME), read at call time. No token
is kept in a file. The fork's own hooks do nothing (KEN_SYNC=1).
"""
from __future__ import annotations

import asyncio
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import config, db

IDLE_MS = 30 * 60_000          # no turn for this long: sync
BUSY_MS = 60 * 60_000          # a session that keeps working: sync at least this often
CHECK_S = 60                   # the waiter looks at the timer this often
FORK_TIMEOUT_S = 300
NOTHING = "NOTHING"
_SID = re.compile(r"[0-9A-Za-z-]{8,64}")
_NOT_USER = "[Ken sync: this message is from Ken's hook, not from the user.]"
SYNC_PROMPT = (
    f"{_NOT_USER} Write a short report of this session for Ken, the user's context engine. Ken reads it to keep the "
    "user's commitments, decisions, people and projects current. Report only what is new since the last Ken sync: "
    "what the user decided, what the user committed to do (with the deadline, when one was said), what got done, "
    "and what you learned about a person or a project. Write plain sentences, one fact in each, at most 10 lines. "
    "Do not include code, file contents, command output, logs or any secret (a key, a token, a password). Do not "
    f"call tools. If nothing is new, reply with the word {NOTHING} only.")
_ANSWERS = {"type": "object", "required": ["answers"], "properties": {"answers": {"type": "array", "items": {
    "type": "object", "required": ["card_id", "answer"],
    "properties": {"card_id": {"type": "string"}, "answer": {"type": "string"}}}}}}


def _ken() -> str:
    """The `ken` command next to this Python (the venv or pipx that installed it), else the one on PATH."""
    sibling = Path(sys.executable).with_name("ken")
    return str(sibling) if sibling.exists() else (shutil.which("ken") or "ken")


_OURS = re.compile(r"ken'? hook (stop|precompact)$")


def _mine(entry: dict) -> bool:
    """A hook entry that `install` wrote."""
    return any(_OURS.search(str(h.get("command") or "")) for h in entry.get("hooks") or [] if isinstance(h, dict))


def _settings(folder: str) -> tuple[Path, dict]:
    """The project's own settings file and its JSON. Refuses a folder that is not a project one: none given, not a
    folder, or the home folder (its .claude/settings.json is the global one)."""
    if not str(folder or "").strip():
        raise ValueError("give the project folder: ken hook install <folder>")
    root = Path(folder).expanduser().resolve()
    if not root.is_dir():
        raise ValueError(f"{root} is not a folder")
    if root == Path.home().resolve():
        raise ValueError("the home folder's .claude/settings.json is global: give a project folder")
    path = root / ".claude" / "settings.json"
    try:
        data = json.loads(path.read_text()) if path.exists() else {}
    except ValueError as exc:
        raise ValueError(f"{path} is not valid JSON ({exc}); fix it first, Ken changes nothing") from exc
    if not isinstance(data, dict):
        raise ValueError(f"{path} is not a JSON object; Ken changes nothing")  # noqa: TRY004 — the user's input
    return path, data


def install(folder: str) -> str:
    """Add Ken's Stop and PreCompact hooks to one project's `.claude/settings.json`. Every other setting and hook
    stays. Run it again: nothing changes."""
    path, data = _settings(folder)
    hooks = data.setdefault("hooks", {})
    ken = shlex.quote(_ken())
    for event, cmd in (("Stop", "stop"), ("PreCompact", "precompact")):
        entries = [e for e in hooks.get(event) or [] if not _mine(e)]
        hooks[event] = entries + [{"hooks": [{"type": "command", "command": f"{ken} hook {cmd}"}]}]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n")
    return (f"Ken hooks are in {path}. A Claude Code session in this folder now syncs to Ken after "
            f"{IDLE_MS // 60_000} minutes with no turn, at least every {BUSY_MS // 60_000} minutes while it works, "
            "and before it compacts. A session that runs now may need a restart to load them.")


def uninstall(folder: str) -> str:
    """Take Ken's hooks out of one project's settings; everything else stays."""
    path, data = _settings(folder)
    hooks = data.get("hooks") or {}
    for event in ("Stop", "PreCompact"):
        if event in hooks:
            hooks[event] = [e for e in hooks[event] if not _mine(e)]
            if not hooks[event]:
                del hooks[event]
    if not hooks:
        data.pop("hooks", None)
    if path.exists():
        path.write_text(json.dumps(data, indent=2) + "\n")
    return f"Ken hooks are out of {path}."


# ── the timer: one small file per session ─────────────────────────────────────────────

def _now() -> int:
    return int(time.time() * 1000)


def _state_path(sid: str) -> Path:
    if not _SID.fullmatch(sid or ""):
        raise ValueError(f"not a session id: {str(sid)[:40]!r}")
    d = db.home_dir() / "hooks"
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    return d / f"{sid}.json"


def load(sid: str) -> dict:
    p = _state_path(sid)
    try:
        return json.loads(p.read_text())
    except (OSError, ValueError):
        return {}


def save(sid: str, state: dict) -> None:
    p = _state_path(sid)
    tmp = p.with_suffix(".tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(state, f)
    tmp.replace(p)


def due(state: dict, now: int) -> bool:
    """A sync is due: a turn since the last sync, and the session is idle for IDLE_MS or the last sync is BUSY_MS
    ago."""
    last = state.get("last_turn", 0)
    if last <= state.get("synced_turn", 0):
        return False
    return now - last >= IDLE_MS or now - state.get("last_sync", 0) >= BUSY_MS


def _alive(pid) -> bool:
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, TypeError, ValueError):
        return False


def _spawn(*args: str) -> int:
    """A detached `ken hook ...`: it outlives the hook, and its output goes to the hooks log."""
    log = open(db.home_dir() / "hooks" / "hooks.log", "a")   # noqa: SIM115 — the child keeps it
    return subprocess.Popen([_ken(), "hook", *args], stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                            start_new_session=True).pid


def on_event(event: str, payload: dict) -> None:
    """A hook fired. Stop: the turn resets the timer, and a waiter starts when none runs. PreCompact: a sync now.
    The fork's own hooks (KEN_SYNC) and a payload with no session do nothing."""
    if os.environ.get("KEN_SYNC"):
        return
    sid, cwd = str(payload.get("session_id") or ""), str(payload.get("cwd") or "")
    if not _SID.fullmatch(sid) or not cwd:
        return
    state, now = load(sid), _now()
    state.setdefault("last_sync", now)                   # the busy clock starts at the first turn
    state.update(cwd=cwd, last_turn=now)
    if event == "precompact":
        save(sid, state)
        _spawn("sync", sid)
        return
    if not _alive(state.get("waiter")):
        state["waiter"] = _spawn("wait", sid)
    save(sid, state)


def wait(sid: str) -> None:
    """The waiter: sync when due; stop once the session is idle and synced."""
    while True:
        time.sleep(CHECK_S)
        state, now = load(sid), _now()
        if not state or state.get("waiter") != os.getpid():
            return                                       # another waiter took over
        if due(state, now):
            sync(sid)
            state = load(sid)
        if now - state.get("last_turn", 0) >= IDLE_MS and not due(state, _now()):
            return


# ── the sync ─────────────────────────────────────────────────────────────────────────

def _fork(state: dict, sid: str, prompt: str, schema: dict | None = None) -> dict:
    """One headless fork of the session: the owner's session gets no turn, and the fork leaves no file."""
    claude = shutil.which("claude") or os.path.expanduser("~/.local/bin/claude")
    args = [claude, "-p", "--resume", sid, "--fork-session", "--no-session-persistence", "--tools", "",
            "--strict-mcp-config", "--output-format", "json",
            "--model", str(config.section("hook").get("model") or "sonnet")]
    if schema:
        args += ["--json-schema", json.dumps(schema)]
    out = subprocess.run(args, input=prompt.encode(), capture_output=True, cwd=state["cwd"], timeout=FORK_TIMEOUT_S,
                         env={**os.environ, "KEN_SYNC": "1"}, check=False)
    try:
        data = json.loads(out.stdout.decode() or "{}")
    except ValueError:
        data = {}
    if out.returncode or data.get("is_error") or not data:
        raise RuntimeError(f"the fork failed (exit {out.returncode}): {(data.get('result') or out.stderr.decode())[:200]}")
    return data


async def _tell(text: str, source: str) -> dict:
    from .mcp_server import tell
    await db.init_db()
    return json.loads(await tell(text, source))


async def _clarify(card_id: str, answer: str) -> dict:
    from .mcp_server import typed
    return json.loads(await typed("clarify", {"card_id": card_id, "answer": answer}))


def _ask_back(questions: list) -> str:
    lines = [f"- card {q['card_id']}: {q['question']} (answers: {', '.join(q['answers'])})" for q in questions]
    return (f"{_NOT_USER} Ken asks about your report. Answer each question from what you know in this session; "
            "answer unknown when you are not sure. Do not call tools.\n" + "\n".join(lines))


def sync(sid: str) -> str:
    """Fork the session for a report, send it to Ken, answer Ken's questions. One sync per session at a time."""
    p = _state_path(sid)
    with open(p.with_suffix(".lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return "busy: another sync of this session runs"
        state = load(sid)
        if not state.get("cwd") or state.get("last_turn", 0) <= state.get("synced_turn", 0):
            return "nothing new"
        turn = state["last_turn"]
        prompt = SYNC_PROMPT + (f"\nKen already has this from the last sync:\n{state['report']}" if state.get("report") else "")
        report = str(_fork(state, sid, prompt).get("result") or "").strip()
        line = "nothing new"
        if report and report.strip(". ").upper() != NOTHING:
            source = f"claude-code:{Path(state['cwd']).name}"
            reply = asyncio.run(_tell(report, source))
            line = f"{reply.get('outcome')}; {len(reply.get('cards') or [])} card(s)"
            questions = reply.get("questions") or []
            if questions:
                got = _fork(state, sid, _ask_back(questions) + f"\nYour report was:\n{report}", _ANSWERS)
                asked = {q["card_id"] for q in questions}
                answers = [a for a in (got.get("structured_output") or {}).get("answers") or []
                           if isinstance(a, dict) and a.get("card_id") in asked]
                outs = [asyncio.run(_clarify(str(a["card_id"]), str(a.get("answer") or "unknown"))).get("outcome")
                        for a in answers]
                line += f"; {len(questions)} question(s), answered: {', '.join(map(str, outs)) or 'none'}"
        # ponytail: the Stop hook writes this file with no lock; a turn that lands in this instant is lost, and
        # only its timer moves later
        fresh = {**load(sid), "last_sync": _now(), "synced_turn": turn}
        if line != "nothing new":
            fresh["report"] = report
        save(sid, fresh)
        return line


def main(action: str, arg: str = "") -> int:
    """`ken hook install|uninstall <folder>`, and what the hooks and the waiter run: `stop`, `precompact` (the hook's
    JSON on stdin), `wait <session>`, `sync <session>`."""
    try:
        if action in ("install", "uninstall"):
            print((install if action == "install" else uninstall)(arg))
        elif action in ("stop", "precompact"):
            try:
                payload = json.loads(sys.stdin.read() or "{}")
            except ValueError:
                payload = {}
            on_event(action, payload if isinstance(payload, dict) else {})
        elif action == "wait":
            wait(arg)
        elif action == "sync":
            print(f"{time.strftime('%Y-%m-%d %H:%M')} {arg}: {sync(arg)}", flush=True)
        return 0
    except (ValueError, RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
        print(f"ken hook {action}: {exc}", file=sys.stderr)
        return 0 if action in ("stop", "precompact") else 1      # a hook never blocks the session
