"""Claude Code hooks that keep Ken current: `ken hook install <folder>`, and the sync runner they start.

Only in a project folder the owner opts in: the hooks go into `<folder>/.claude/settings.local.json`, never into
a global settings file, and never into `settings.json` (a repo often commits it, and the hooks hold this machine's
paths). The agent writes the report; Ken never reads the session log, a tool's output or a file.

- The Stop hook (after each turn) only resets a local timer: `KEN_HOME/hooks/<session>.json`, and it starts one
  waiter for the session when none runs.
- The waiter syncs after IDLE_MS with no turn, or after BUSY_MS since the last sync in a session that keeps
  working. It stops after an idle sync. A sync that fails waits BUSY_MS before the next try; the error stays in
  the timer file.
- The PreCompact hook syncs at once, before Claude Code compacts the session.
- A sync forks the session headless: `claude -p --resume <id> --fork-session --no-session-persistence`, with no
  tools and no MCP servers. The owner's open session gets no turn, and the fork leaves no session file. The fork
  answers with a short report, and the runner sends it to Ken with `tell(source="claude-code:<project>")`, which
  refuses a report that holds a secret (secret_blocked). When Ken asks back (`questions`), a second fork answers
  them, each with one of the answers the card offers, and the runner sends each answer with `clarify`.

The runner reaches Ken through the terminal app when it finds `ken-tui` (next to this package, or on PATH):
`ken-tui call tell|clarify`, to the Ken that the app finds: the local engine of the Ken home first (the `http` section
of config.yaml), else the app's sign-in to KEN_URL that it keeps in the macOS Keychain. Then a report that holds a
secret is refused here, so it never leaves this machine. With no `ken-tui`, the runner reaches the engine on
this machine as `ken decide` does: the Ken home (KEN_HOME), read at call time. No token is kept in a file, and the
hooks log says which way each sync went. The fork's own hooks do nothing (KEN_SYNC=1).
"""
from __future__ import annotations

import asyncio
import contextlib
import fcntl
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from . import config, db, filters

IDLE_MS = 30 * 60_000          # no turn for this long: sync
BUSY_MS = 60 * 60_000          # a session that keeps working: sync at least this often
CHECK_S = 60                   # the waiter looks at the timer this often
FORK_TIMEOUT_S = 300
CALL_TIMEOUT_S = 180           # one `ken-tui call`: Ken's `tell` waits up to 90 s for the engine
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
_EVENTS = {"Stop": "stop", "PreCompact": "precompact"}
_FILES = ("settings.local.json", "settings.json")      # install writes the first; uninstall cleans both


def tui() -> str | None:
    """The terminal app: the `ken-tui` binary next to this package, else on PATH. It finds the local engine or its sign-in to KEN_URL."""
    here = Path(__file__).with_name("ken-tui")
    return str(here) if os.access(here, os.X_OK) else shutil.which("ken-tui")


def _ken() -> str:
    """The `ken` command next to this Python (the venv or pipx that installed it), else the one on PATH."""
    sibling = Path(sys.executable).with_name("ken")
    return str(sibling) if sibling.exists() else (shutil.which("ken") or "ken")


_OURS = re.compile(r"(?:^|/)ken'? hook (?:stop|precompact)$")      # `ken` or `/path/ken`, never `my-ken`


def _ours(h) -> bool:
    """A hook that `install` wrote."""
    return isinstance(h, dict) and bool(_OURS.search(str(h.get("command") or "")))


def _strip(entries: list) -> list:
    """One event's entries with Ken's hooks taken out. The owner's hooks in the same entry stay; an entry goes only
    when Ken's hooks were all it held."""
    out = []
    for e in entries:
        inner = e.get("hooks") if isinstance(e, dict) else None
        if isinstance(inner, list) and any(map(_ours, inner)):
            if kept := [h for h in inner if not _ours(h)]:
                out.append({**e, "hooks": kept})
        else:
            out.append(e)
    return out


def _write(path: Path, text: str) -> None:
    """Write a file whole or not at all: a temp file in the same folder, then a rename. A file that exists keeps its
    mode (a new one gets 0600), and a link keeps pointing at it."""
    path = path.resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
        if path.exists():
            os.chmod(tmp, stat.S_IMODE(path.stat().st_mode))
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _project(folder: str) -> Path:
    """The project's `.claude` folder. Refuses a folder that is not a project one: none given, not a folder, or the
    home folder (its .claude holds the global settings)."""
    if not str(folder or "").strip():
        raise ValueError("give the project folder: ken hook install <folder>")
    root = Path(folder).expanduser().resolve()
    if not root.is_dir():
        raise ValueError(f"{root} is not a folder")
    if root == Path.home().resolve():
        raise ValueError("the home folder's .claude holds the global settings: give a project folder")
    return root / ".claude"


def _read(path: Path) -> dict:
    """One settings file's JSON, in the shape Claude Code reads; else a refusal, and Ken changes nothing."""
    try:
        data = json.loads(path.read_text()) if path.exists() else {}
    except ValueError as exc:
        raise ValueError(f"{path} is not valid JSON ({exc}); fix it first, Ken changes nothing") from exc
    hooks = data.get("hooks", {}) if isinstance(data, dict) else None
    if not isinstance(hooks, dict) or any(not isinstance(hooks.get(e, []), list) for e in _EVENTS):
        raise ValueError(f"{path}: the file or its \"hooks\" is not in the shape Claude Code reads "
                         "(an object of event lists); fix it first, Ken changes nothing")
    return data


def _dump(data: dict) -> str:
    return json.dumps(data, indent=2) + "\n"


def install(folder: str) -> str:
    """Add Ken's Stop and PreCompact hooks to one project's `.claude/settings.local.json`. Every other setting and
    hook stays. Run it again: nothing changes."""
    path = _project(folder) / _FILES[0]
    data = _read(path)
    hooks = data.setdefault("hooks", {})
    ken = shlex.quote(_ken())
    for event, cmd in _EVENTS.items():
        hooks[event] = _strip(hooks.get(event, [])) + [{"hooks": [{"type": "command", "command": f"{ken} hook {cmd}"}]}]
    _write(path, _dump(data))
    return (f"Ken hooks are in {path}. A Claude Code session in this folder now syncs to Ken after "
            f"{IDLE_MS // 60_000} minutes with no turn, at least every {BUSY_MS // 60_000} minutes while it works, "
            "and before it compacts. A session that runs now may need a restart to load them.")


def uninstall(folder: str) -> str:
    """Take Ken's hooks out of the project's `settings.local.json` and `settings.json`; everything else stays. Both
    files are read first: one that Ken cannot read stops the uninstall before any write."""
    claude = _project(folder)
    files = [(p, _read(p)) for p in (claude / name for name in _FILES) if p.exists()]
    changed = []
    for path, data in files:
        before, hooks = _dump(data), data.get("hooks", {})
        for event in _EVENTS:
            if event in hooks:
                hooks[event] = _strip(hooks[event])
                if not hooks[event]:
                    del hooks[event]
        if before != _dump(data):
            if not hooks:
                del data["hooks"]
            _write(path, _dump(data))
            changed.append(str(path))
    return f"Ken hooks are out of {', '.join(changed)}." if changed else f"No Ken hooks in {claude}."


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
    _write(_state_path(sid), json.dumps(state))


@contextlib.contextmanager
def _locked(sid: str):
    """Hold the timer file while one writer reads and changes it: the Stop hook, the waiter, a sync. Each holds it
    for a moment only; the long sync has its own lock."""
    with open(_state_path(sid).with_name(f"{sid}.state.lock"), "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def _update(sid: str, **fields) -> None:
    """Change some fields of the timer file; a field given as None goes."""
    with _locked(sid):
        state = {**load(sid), **fields}
        save(sid, {k: v for k, v in state.items() if v is not None})


def due(state: dict, now: int) -> bool:
    """A sync is due: a turn since the last sync, no failed sync in the last BUSY_MS (`retry_at`), and the session
    is idle for IDLE_MS or the last sync is BUSY_MS ago."""
    last = state.get("last_turn", 0)
    if last <= state.get("synced_turn", 0) or now < state.get("retry_at", 0):
        return False
    return now - last >= IDLE_MS or now - state.get("last_sync", 0) >= BUSY_MS


def _alive(pid) -> bool:
    """A waiter runs with this pid: the process is there and its command is `ken hook wait` (after a reboot, a
    pid in the timer file can belong to another process)."""
    try:
        out = subprocess.run(["ps", "-ww", "-p", str(int(pid)), "-o", "command="], capture_output=True, text=True,
                             timeout=5, check=False)
    except (OSError, TypeError, ValueError, subprocess.TimeoutExpired):
        return False
    return " hook wait " in f"{out.stdout.strip()} "


def _spawn(*args: str) -> int:
    """A detached `ken hook ...`: it outlives the hook, and its output goes to the hooks log. It runs on this same
    Python, so its pid is the pid of the runner itself (a shell wrapper would have a pid of its own)."""
    log = open(db.home_dir() / "hooks" / "hooks.log", "a")   # noqa: SIM115 — the child keeps it
    return subprocess.Popen([sys.executable, "-m", "ken", "hook", *args], stdin=subprocess.DEVNULL, stdout=log,
                            stderr=log, start_new_session=True).pid


def on_event(event: str, payload: dict) -> None:
    """A hook fired. Stop: the turn resets the timer, and a waiter starts when none runs. PreCompact: a sync now.
    The fork's own hooks (KEN_SYNC) and a payload with no session do nothing."""
    if os.environ.get("KEN_SYNC"):
        return
    sid, cwd = str(payload.get("session_id") or ""), str(payload.get("cwd") or "")
    if not _SID.fullmatch(sid) or not cwd:
        return
    with _locked(sid):
        state, now = load(sid), _now()
        if now - state.get("last_turn", 0) >= IDLE_MS:
            state["last_sync"] = now       # a new session, or one resumed after a pause: the busy clock starts now
        state.update(cwd=cwd, last_turn=now)
        save(sid, state)                   # the turn first: a spawn that fails loses nothing
        if event == "stop" and not _alive(state.get("waiter")):
            state["waiter"] = _spawn("wait", sid)
            save(sid, state)
    if event == "precompact":
        _spawn("sync", sid)


def wait(sid: str) -> None:
    """The waiter: sync when due; stop once the session is idle and synced, or idle after a failed sync (the next
    turn starts a new waiter, and `retry_at` holds the next try back). It takes its pid out of the timer file
    when it stops."""
    me = os.getpid()
    while True:
        time.sleep(CHECK_S)
        if load(sid).get("waiter") != me:
            return                                       # another waiter took over
        if due(load(sid), _now()):
            try:
                print(f"{time.strftime('%Y-%m-%d %H:%M')} {sid}: {sync(sid)}", flush=True)
            except Exception as exc:                     # noqa: BLE001 — sync kept it in the timer file
                print(f"{time.strftime('%Y-%m-%d %H:%M')} {sid}: the sync failed: {exc}", flush=True)
        with _locked(sid):                               # the Stop hook checks the waiter under the same lock
            state, now = load(sid), _now()
            if state.get("waiter") != me:
                return
            if now - state.get("last_turn", 0) >= IDLE_MS and not due(state, now):
                save(sid, {k: v for k, v in state.items() if k != "waiter"})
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


def _cloud(app: str, tool: str, args: dict) -> dict:
    """One MCP call through `ken-tui call`, to the Ken that the app finds. It prints the JSON result, or one error
    line and exit 1."""
    out = subprocess.run([app, "call", tool, json.dumps(args)], capture_output=True, text=True,
                         timeout=CALL_TIMEOUT_S, check=False)
    if out.returncode:
        raise RuntimeError((out.stderr.strip() or f"ken-tui call {tool}: exit {out.returncode}")[:300])
    return json.loads(out.stdout)


async def _tell(text: str, source: str) -> dict:
    """The report to Ken through the MCP `tell`. A text that holds a secret is refused (secret_blocked), so such a
    report is never stored: through ken-tui, here, before it leaves this machine; else by the engine's `tell`."""
    if app := tui():
        if filters.secret(text, source):
            return {"outcome": "secret_blocked", "cards": []}
        return _cloud(app, "tell", {"text": text, "source": source})
    from .mcp_server import tell
    await db.init_db()
    return json.loads(await tell(text, source))


async def _clarify(card_id: str, answer: str) -> dict:
    if app := tui():
        return _cloud(app, "clarify", {"card_id": card_id, "answer": answer})
    from .mcp_server import typed
    return json.loads(await typed("clarify", {"card_id": card_id, "answer": answer}))


def _ask_back(questions: list) -> str:
    lines = [f"- card {q['card_id']}: {q['question']} (answers: {', '.join(q['answers'])})" for q in questions]
    return (f"{_NOT_USER} Ken asks about your report. Answer each question from what you know in this session; "
            "answer unknown when you are not sure. Do not call tools.\n" + "\n".join(lines))


def _answer(state: dict, sid: str, report: str, questions: list) -> str:
    """A second fork answers Ken's questions. The schema lets each card take only the answers it offers, and the
    runner drops any other answer before it reaches `clarify`."""
    offered = {str(q["card_id"]): [str(a) for a in q.get("answers") or []] for q in questions}
    schema = {"type": "object", "required": ["answers"], "properties": {"answers": {"type": "array", "items": {
        "anyOf": [{"type": "object", "required": ["card_id", "answer"], "additionalProperties": False,
                   "properties": {"card_id": {"enum": [cid]}, "answer": {"enum": answers}}}
                  for cid, answers in offered.items()]}}}}
    got = _fork(state, sid, _ask_back(questions) + f"\nYour report was:\n{report}", schema)
    answers = [a for a in (got.get("structured_output") or {}).get("answers") or []
               if isinstance(a, dict) and a.get("answer") in offered.get(str(a.get("card_id")), [])]
    outs = [asyncio.run(_clarify(str(a["card_id"]), str(a["answer"]))).get("outcome") for a in answers]
    return f"; {len(questions)} question(s), answered: {', '.join(map(str, outs)) or 'none'}"


def sync(sid: str) -> str:
    """Fork the session for a report, send it to Ken, answer Ken's questions. One sync per session at a time. The
    timer file records the sync as soon as Ken has the report, so a failed ask-back never sends it twice; a failed
    fork or tell holds the next try back for BUSY_MS and keeps the error."""
    with open(_state_path(sid).with_name(f"{sid}.sync.lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return "busy: another sync of this session runs"
        state = load(sid)
        if not state.get("cwd") or state.get("last_turn", 0) <= state.get("synced_turn", 0):
            return "nothing new"
        turn = state["last_turn"]
        prompt = SYNC_PROMPT + (f"\nKen already has this from the last sync:\n{state['report']}" if state.get("report") else "")
        reply = None
        try:
            report = str(_fork(state, sid, prompt).get("result") or "").strip()
            if report and report.strip(". ").upper() != NOTHING:
                reply = asyncio.run(_tell(report, f"claude-code:{Path(state['cwd']).name}"))
        except Exception as exc:
            _update(sid, retry_at=_now() + BUSY_MS, error=f"{time.strftime('%Y-%m-%d %H:%M')} {exc}"[:300])
            raise
        kept = reply and reply.get("outcome") != "secret_blocked"       # Ken has this report now
        _update(sid, last_sync=_now(), synced_turn=turn, retry_at=None, error=None,
                report=report if kept else state.get("report"))
        if not reply:
            return "nothing new"
        line = f"{reply.get('outcome')}; {len(reply.get('cards') or [])} card(s)"
        if questions := reply.get("questions") or []:
            try:
                line += _answer(state, sid, report, questions)
            except Exception as exc:                     # noqa: BLE001 — the owner still gets each card
                line += f"; {len(questions)} question(s) not answered ({exc}): the cards go to the owner"
        return f"{line}; via {'ken-tui' if tui() else 'the local engine'}"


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
