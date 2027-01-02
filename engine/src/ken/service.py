"""`ken service install|uninstall|status` — run the engine in the background, started at
login: a launchd agent on macOS, a systemd user unit on Linux.

The service runs the same `ken run` you would type, pinned to this KEN_HOME. Two engines
never tick one database: the engine lock (db.acquire_engine_lock) makes a second engine
exit at once, and install refuses while a terminal engine holds that lock.

When config.yaml has an `http` section, a second job keeps `ken-mcp --http` running: the
MCP server that the terminal app, the hooks and your apps reach. Install refuses while a
`ken-mcp --http` that you started by hand holds its port. With that section and `ken-net` on PATH,
a third job keeps `ken-net serve` running: Ken on your tailnet (net/README.md).

`ken service install --connect`, on another machine, installs only `ken-net connect`: the local
door to that Ken. It needs no engine and no config.yaml.

In both modes, when the git clone of Ken is there (~/src/ken, or KEN_SRC), one more job runs
`ken update` every hour (update.py): the machine follows the releases.
"""
from __future__ import annotations

import os
import plistlib
import re
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

from . import config, db

LABEL = "com.kenninglabs.ken"
UNIT = "ken.service"
MCP_LABEL = "com.kenninglabs.ken-mcp"
MCP_UNIT = "ken-mcp.service"
NET_LABEL = "com.kenninglabs.ken-net"
NET_UNIT = "ken-net.service"
UPDATE_LABEL = "com.kenninglabs.ken-update"
UPDATE_UNIT = "ken-update.service"
UPDATE_TIMER = "ken-update.timer"
_WHAT = {LABEL: "the engine", MCP_LABEL: "ken-mcp --http", NET_LABEL: "ken-net", UPDATE_LABEL: "ken update"}
# the tools that `ken update` runs (and `ken service install` after it looks up): their folders go on its PATH
_UPDATE_TOOLS = ("claude", "ken", "ken-net", "ken-tui", "git", "uv", "bun", "go")


def _run(cmd: list[str]) -> subprocess.CompletedProcess:
    """The one door to launchctl/systemctl (tests replace it). Never raises."""
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        return subprocess.CompletedProcess(cmd, 127, "", str(exc))


def _command(script: str = "ken", module: str = "ken", arg: str = "run") -> list[str]:
    # The `ken` script on PATH, not sys.executable: `uv tool upgrade` (or a reinstall on a
    # new Python) can rebuild the tool venv and move its python, but keeps the ~/.local/bin/ken
    # shim the user types. Not resolved, so the plist follows the shim, not today's target.
    # No `ken` on PATH (a dev venv run by path) → this python, which is all we can name.
    found = shutil.which(script)
    return [os.path.abspath(found), arg] if found else [sys.executable, "-m", module, arg]


def _http() -> dict:
    return config.section("http", str(db.home_dir() / "config.yaml"))


def addr() -> tuple[str, int]:
    """The host and port of `ken-mcp --http` to knock on (a bind-all host: loopback)."""
    http = _http()
    host = str(http.get("host") or "127.0.0.1")
    return ("127.0.0.1" if host in ("*", "0.0.0.0", "::") else host), int(http.get("port", 8765))


def src_dir() -> Path:
    """The git clone that `ken update` installs from: KEN_SRC, else ~/src/ken (README.md)."""
    return Path(os.path.expanduser(os.environ.get("KEN_SRC") or "~/src/ken"))


def installed_mode() -> str | None:
    """How `ken service install` ran on this machine, from its jobs: "server" (the engine),
    "connect" (only ken-net connect), or None (no service)."""
    mac = sys.platform == "darwin"
    if (plist_path() if mac else unit_path()).exists():
        return "server"
    if (plist_path(NET_LABEL) if mac else unit_path(NET_UNIT)).exists():
        return "connect"
    return None


def _jobs(connect: bool = False) -> list[tuple[str, str, list[str], Path]]:
    """(launchd label, systemd unit, command, log) of each job: the engine, and `ken-mcp --http`
    and `ken-net serve` when config.yaml has an `http` section (ken-net only when it is on PATH).
    connect: only `ken-net connect`. Both: `ken update` every hour, when the git clone is there.
    `ken update` sets KEN_UPDATING when it runs this install: its own job stays as it is, as a
    bootout of that job would stop the update that runs now."""
    net = shutil.which("ken-net")
    update = [] if os.environ.get("KEN_UPDATING") or not (src_dir() / ".git").exists() else [
        (UPDATE_LABEL, UPDATE_UNIT, _command(arg="update"), update_log())]
    if connect:
        return [(NET_LABEL, NET_UNIT, [os.path.abspath(net), "connect"], _net_log()), *update]
    jobs = [(LABEL, UNIT, _command(), _log())]
    if _http():
        jobs.append((MCP_LABEL, MCP_UNIT, _command("ken-mcp", "ken.mcp_server", "--http"),
                     _home() / "logs" / "mcp.log"))
        if net:
            jobs.append((NET_LABEL, NET_UNIT, [os.path.abspath(net), "serve"], _net_log()))
    return jobs + update


def _busy(host: str, port: int) -> bool:
    """True when something answers on the port: a `ken-mcp --http` started by hand."""
    with socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET) as s:
        s.settimeout(1)
        return s.connect_ex((host, port)) == 0


def _home() -> Path:
    return db.home_dir().resolve()


def _env(tools: tuple[str, ...] = ("claude",)) -> dict[str, str]:
    """KEN_HOME pinned (absolute), and a PATH with the folders of `tools` on it: a login service
    gets a bare PATH, and the claude-code provider runs `claude -p`."""
    dirs = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    for tool in reversed(tools):
        found = shutil.which(tool)
        if found and (d := os.path.dirname(os.path.abspath(found))) not in dirs:
            dirs.insert(0, d)
    return {"KEN_HOME": str(_home()), "PATH": ":".join(dirs),
            "PYTHONUNBUFFERED": "1"}            # the log shows each line as it happens


def _log() -> Path:
    return _home() / "logs" / "engine.log"


def _net_log() -> Path:
    return _home() / "logs" / "net.log"


def update_log() -> Path:
    return _home() / "logs" / "update.log"


def _last_line(log: Path) -> None:
    lines = log.read_text(errors="replace").splitlines() if log.exists() else []
    if lines:
        print(f"  last log: {lines[-1]}")


def _size(path: Path) -> int:
    return path.stat().st_size if path.exists() else 0


def _net_report(jobs: list, start: int) -> None:
    """After install: ken-net's login link (the first time) or its ready line, from what its log
    got after `start`. It waits up to 15 s."""
    if not any(job[0] == NET_LABEL for job in jobs):
        if _http():
            print("ken service: no ken-net on PATH, so Ken stays off your tailnet (see net/README.md).")
        return
    log = _net_log()
    for _ in range(30):
        text = log.read_bytes()[start:].decode(errors="replace") if log.exists() else ""
        if m := re.search(r"ken-net: (https://\S+/mcp goes to .+|use \S+: it goes to .+)", text):
            print(f"ken-net: ready. {m[1]}")
            return
        if m := re.search(r"open this link and log in:\s+(https://\S+)", text):
            print(f"ken-net: log in once: {m[1]}")
            return
        time.sleep(0.5)
    print(f"ken-net: not ready after 15 s. To see its login link or its error: ken-net status, or its log {log}")


def plist_path(label: str = LABEL) -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{label}.plist"


def unit_path(unit: str = UNIT) -> Path:
    return Path.home() / ".config" / "systemd" / "user" / unit


def _err(msg: str) -> int:
    print(f"ken service: {msg}", file=sys.stderr)
    return 2


def _check_install(connect: bool, service_file: Path, mcp_file: Path) -> int:
    """0 = go ahead. Refuse before `ken init`, and while a terminal engine runs: with no
    service file yet, a held engine lock can only be an engine someone started by hand.
    The same for `ken-mcp --http`: with no service file for it, a busy port is a server in a terminal.
    connect: only ken-net must be on PATH."""
    if connect:
        return 0 if shutil.which("ken-net") else _err(
            "ken-net is not on PATH. Build it: cd net && go build -o ~/.local/bin/ken-net . (see net/README.md)")
    if not (db.home_dir() / "config.yaml").exists():
        return _err(f"Ken is not set up in {db.home_dir()} — run `ken init` first.")
    if not service_file.exists() and db.engine_is_running():
        return _err("an engine already runs (in a terminal?). Stop it (Ctrl-C), then run "
                    "`ken service install` again.")
    host, port = addr()
    if _http() and not mcp_file.exists() and _busy(host, port):
        return _err(f"port {port} is in use (`ken-mcp --http` in a terminal?). Stop it (Ctrl-C), then run "
                    "`ken service install` again.")
    return 0


def _mkdirs() -> None:
    for d in (_home(), _home() / "logs"):
        d.mkdir(mode=0o700, parents=True, exist_ok=True)


def _plist(label: str, command: list[str], log: Path) -> dict:
    if label == UPDATE_LABEL:     # one run an hour, not a daemon. Its lines go to the log: stdout stays out
        return {"Label": label, "ProgramArguments": command, "StartInterval": 3600,
                "EnvironmentVariables": {**_env(_UPDATE_TOOLS), "KEN_SRC": str(src_dir().resolve())},
                "StandardOutPath": "/dev/null", "StandardErrorPath": str(log)}
    return {"Label": label, "ProgramArguments": command, "EnvironmentVariables": _env(),
            "RunAtLoad": True, "KeepAlive": True,
            "StandardOutPath": str(log), "StandardErrorPath": str(log)}


def _when(label: str) -> str:
    return "runs every hour" if label == UPDATE_LABEL else "runs now and at every login"


def _mac_install(connect: bool = False) -> int:
    if rc := _check_install(connect, plist_path(), plist_path(MCP_LABEL)):
        return rc
    _mkdirs()
    domain = f"gui/{os.getuid()}"
    jobs, start = _jobs(connect), _size(_net_log())
    for label, _unit, command, log in jobs:
        plist = plist_path(label)
        plist.parent.mkdir(parents=True, exist_ok=True)
        plist.write_bytes(plistlib.dumps(_plist(label, command, log)))
        _run(["launchctl", "bootout", f"{domain}/{label}"])        # a reinstall: "not loaded" is fine
        # bootout returns before the old job has exited, and a bootstrap of a label that is still
        # loaded fails ("Bootstrap failed: 5: Input/output error"): try again for up to 10 s.
        for _ in range(20):
            r = _run(["launchctl", "bootstrap", domain, str(plist)])
            if r.returncode == 0:
                break
            time.sleep(0.5)
        else:
            return _err(f"launchctl bootstrap failed: {(r.stderr or r.stdout).strip() or r.returncode}")
        print(f"ken service: installed {plist} — {_WHAT[label]} {_when(label)}.\n  log: {log}")
    _net_report(jobs, start)
    return 0


def _mac_uninstall() -> int:
    for label in (LABEL, MCP_LABEL, NET_LABEL, UPDATE_LABEL):
        _run(["launchctl", "bootout", f"gui/{os.getuid()}/{label}"])
        plist_path(label).unlink(missing_ok=True)
    print("ken service: removed — run `ken run` in a terminal to start the engine by hand.")
    return 0


def _mac_status() -> int:
    jobs = [(label, log) for label, log in ((LABEL, _log()), (MCP_LABEL, _home() / "logs" / "mcp.log"),
                                            (NET_LABEL, _net_log()), (UPDATE_LABEL, update_log()))
            if plist_path(label).exists()]
    if not jobs:
        print("ken service: not installed (`ken service install`)")
        return 1
    for label, log in jobs:
        r = _run(["launchctl", "list", label])
        pid = re.search(r'"PID" = (\d+);', r.stdout)
        idle = "waits for its next hourly run" if label == UPDATE_LABEL else "loaded, not running"
        state = (f"running (pid {pid[1]})" if pid else idle) if r.returncode == 0 else "not loaded"
        print(f"ken service: {'installed' if label == LABEL else _WHAT[label]}, {state}")
        _last_line(log)
    return 0


def _linux_install(connect: bool = False) -> int:
    if rc := _check_install(connect, unit_path(), unit_path(MCP_UNIT)):
        return rc
    _mkdirs()
    env = "".join(f"Environment={k}={v}\n" for k, v in _env().items())
    units, logs = [], []
    jobs, start = _jobs(connect), _size(_net_log())
    for label, name, command, log in jobs:
        unit = unit_path(name)
        unit.parent.mkdir(parents=True, exist_ok=True)
        if label == UPDATE_LABEL:     # a oneshot, started by a timer each hour
            up = "".join(f"Environment={k}={v}\n" for k, v in _env(_UPDATE_TOOLS).items())
            unit.write_text(f"[Unit]\nDescription=Ken update (the newest release)\n\n[Service]\nType=oneshot\n"
                            f"ExecStart={' '.join(command)}\n{up}Environment=KEN_SRC={src_dir().resolve()}\n"
                            f"StandardOutput=null\nStandardError=append:{log}\n")
            unit_path(UPDATE_TIMER).write_text(
                "[Unit]\nDescription=Ken update, every hour\n\n[Timer]\nOnCalendar=hourly\n"
                "RandomizedDelaySec=600\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n")
            units.append(UPDATE_TIMER)
            logs.append(str(log))
            continue
        what = "Ken engine" if label == LABEL else "Ken MCP server (ken-mcp --http)"
        out = ""
        if label == NET_LABEL:       # a file, not the journal: install reads the login link from it
            what, out = "Ken on your tailnet (ken-net)", f"StandardOutput=append:{log}\nStandardError=append:{log}\n"
        unit.write_text(f"[Unit]\nDescription={what}\n\n[Service]\nExecStart={' '.join(command)}\n"
                        f"{env}{out}Restart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n")
        units.append(name)
        logs.append(str(log) if out else f"journalctl --user -u {name}")
    # restart, not `enable --now`: a reinstall (after `ken update`) must start the new code
    for cmd in (["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", *units],
                ["systemctl", "--user", "restart", *units]):
        r = _run(cmd)
        if r.returncode != 0:
            return _err(f"`{' '.join(cmd)}` failed: {(r.stderr or r.stdout).strip() or r.returncode}")
    print(f"ken service: installed {', '.join(units)} — runs now and at every login.\n"
          f"  logs: {', '.join(logs)}\n"
          f"  on a server, to keep it running after you log out: loginctl enable-linger $USER")
    _net_report(jobs, start)
    return 0


def _linux_uninstall() -> int:
    for name in (UNIT, MCP_UNIT, NET_UNIT, UPDATE_TIMER, UPDATE_UNIT):
        _run(["systemctl", "--user", "disable", "--now", name])
        unit_path(name).unlink(missing_ok=True)
    _run(["systemctl", "--user", "daemon-reload"])
    print("ken service: removed — run `ken run` in a terminal to start the engine by hand.")
    return 0


def _linux_status() -> int:
    if not unit_path().exists() and not unit_path(NET_UNIT).exists():
        print("ken service: not installed (`ken service install`)")
        return 1
    if unit_path().exists():
        r = _run(["systemctl", "--user", "is-active", UNIT])
        print(f"ken service: installed, {r.stdout.strip() or 'unknown'} (logs: journalctl --user -u ken)")
    if unit_path(NET_UNIT).exists():
        r = _run(["systemctl", "--user", "is-active", NET_UNIT])
        print(f"ken service: ken-net, {r.stdout.strip() or 'unknown'} (log: {_net_log()})")
    if unit_path(UPDATE_TIMER).exists():
        r = _run(["systemctl", "--user", "is-active", UPDATE_TIMER])
        print(f"ken service: ken update every hour, {r.stdout.strip() or 'unknown'}")
        _last_line(update_log())
    return 0


_ACTIONS = {
    "darwin": {"install": _mac_install, "uninstall": _mac_uninstall, "status": _mac_status},
    "linux": {"install": _linux_install, "uninstall": _linux_uninstall, "status": _linux_status},
}


def main(action: str, connect: bool = False) -> int:
    actions = _ACTIONS.get(sys.platform)
    if not actions:
        return _err(f"a background service is not supported on {sys.platform}. "
                    "Run `ken run` in a terminal and keep it open.")
    return actions[action](connect) if action == "install" else actions[action]()
