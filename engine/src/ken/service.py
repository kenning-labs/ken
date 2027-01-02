"""`ken service install|uninstall|status` — run the engine in the background, started at
login: a launchd agent on macOS, a systemd user unit on Linux.

The service runs the same `ken run` you would type, pinned to this KEN_HOME. Two engines
never tick one database: the engine lock (db.acquire_engine_lock) makes a second engine
exit at once, and install refuses while a terminal engine holds that lock.

When config.yaml has an `http` section, a second job keeps `ken-mcp --http` running: the
MCP server that the terminal app, the hooks and your apps reach. Install refuses while a
`ken-mcp --http` that you started by hand holds its port.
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


def _jobs() -> list[tuple[str, str, list[str], Path]]:
    """(launchd label, systemd unit, command, log) of each job: the engine, and `ken-mcp --http`
    when config.yaml has an `http` section."""
    jobs = [(LABEL, UNIT, _command(), _log())]
    if _http():
        jobs.append((MCP_LABEL, MCP_UNIT, _command("ken-mcp", "ken.mcp_server", "--http"),
                     _home() / "logs" / "mcp.log"))
    return jobs


def _busy(host: str, port: int) -> bool:
    """True when something answers on the port: a `ken-mcp --http` started by hand."""
    with socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET) as s:
        s.settimeout(1)
        return s.connect_ex((host, port)) == 0


def _home() -> Path:
    return db.home_dir().resolve()


def _env() -> dict[str, str]:
    """KEN_HOME pinned (absolute), and a PATH with `claude` on it: a login service gets a
    bare PATH, and the claude-code provider runs `claude -p`."""
    dirs = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    claude = shutil.which("claude")
    if claude:
        dirs.insert(0, os.path.dirname(os.path.abspath(claude)))
    return {"KEN_HOME": str(_home()), "PATH": ":".join(dirs),
            "PYTHONUNBUFFERED": "1"}            # the log shows each line as it happens


def _log() -> Path:
    return _home() / "logs" / "engine.log"


def plist_path(label: str = LABEL) -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{label}.plist"


def unit_path(unit: str = UNIT) -> Path:
    return Path.home() / ".config" / "systemd" / "user" / unit


def _err(msg: str) -> int:
    print(f"ken service: {msg}", file=sys.stderr)
    return 2


def _check_install(service_file: Path, mcp_file: Path) -> int:
    """0 = go ahead. Refuse before `ken init`, and while a terminal engine runs: with no
    service file yet, a held engine lock can only be an engine someone started by hand.
    The same for `ken-mcp --http`: with no service file for it, a busy port is a server in a terminal."""
    if not (db.home_dir() / "config.yaml").exists():
        return _err(f"Ken is not set up in {db.home_dir()} — run `ken init` first.")
    if not service_file.exists() and db.engine_is_running():
        return _err("an engine already runs (in a terminal?). Stop it (Ctrl-C), then run "
                    "`ken service install` again.")
    http = _http()
    host = str(http.get("host") or "127.0.0.1")
    host = "127.0.0.1" if host in ("*", "0.0.0.0", "::") else host     # a bind-all host: ask loopback
    port = int(http.get("port", 8765))
    if http and not mcp_file.exists() and _busy(host, port):
        return _err(f"port {port} is in use (`ken-mcp --http` in a terminal?). Stop it (Ctrl-C), then run "
                    "`ken service install` again.")
    return 0


def _mac_install() -> int:
    if rc := _check_install(plist_path(), plist_path(MCP_LABEL)):
        return rc
    _log().parent.mkdir(parents=True, exist_ok=True)
    domain = f"gui/{os.getuid()}"
    for label, _unit, command, log in _jobs():
        plist = plist_path(label)
        plist.parent.mkdir(parents=True, exist_ok=True)
        plist.write_bytes(plistlib.dumps({
            "Label": label, "ProgramArguments": command, "EnvironmentVariables": _env(),
            "RunAtLoad": True, "KeepAlive": True,
            "StandardOutPath": str(log), "StandardErrorPath": str(log)}))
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
        print(f"ken service: installed {plist} — {'the engine' if label == LABEL else 'ken-mcp --http'} "
              f"runs now and at every login.\n  log: {log}")
    return 0


def _mac_uninstall() -> int:
    for label in (LABEL, MCP_LABEL):
        _run(["launchctl", "bootout", f"gui/{os.getuid()}/{label}"])
        plist_path(label).unlink(missing_ok=True)
    print("ken service: removed — run `ken run` in a terminal to start the engine by hand.")
    return 0


def _mac_status() -> int:
    if not plist_path().exists():
        print("ken service: not installed (`ken service install`)")
        return 1
    for label, log in ((LABEL, _log()), (MCP_LABEL, _home() / "logs" / "mcp.log")):
        if not plist_path(label).exists():
            continue
        r = _run(["launchctl", "list", label])
        pid = re.search(r'"PID" = (\d+);', r.stdout)
        state = (f"running (pid {pid[1]})" if pid else "loaded, not running") if r.returncode == 0 else "not loaded"
        print(f"ken service: {'installed' if label == LABEL else 'ken-mcp --http'}, {state}")
        lines = log.read_text(errors="replace").splitlines() if log.exists() else []
        if lines:
            print(f"  last log: {lines[-1]}")
    return 0


def _linux_install() -> int:
    if rc := _check_install(unit_path(), unit_path(MCP_UNIT)):
        return rc
    env = "".join(f"Environment={k}={v}\n" for k, v in _env().items())
    units = []
    for label, name, command, _log_file in _jobs():
        unit = unit_path(name)
        unit.parent.mkdir(parents=True, exist_ok=True)
        what = "Ken engine" if label == LABEL else "Ken MCP server (ken-mcp --http)"
        unit.write_text(f"[Unit]\nDescription={what}\n\n[Service]\nExecStart={' '.join(command)}\n"
                        f"{env}Restart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n")
        units.append(name)
    for cmd in (["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", *units]):
        r = _run(cmd)
        if r.returncode != 0:
            return _err(f"`{' '.join(cmd)}` failed: {(r.stderr or r.stdout).strip() or r.returncode}")
    print(f"ken service: installed {', '.join(units)} — runs now and at every login.\n"
          f"  logs: journalctl --user {' '.join(f'-u {u}' for u in units)}\n"
          f"  on a server, to keep it running after you log out: loginctl enable-linger $USER")
    return 0


def _linux_uninstall() -> int:
    for name in (UNIT, MCP_UNIT):
        _run(["systemctl", "--user", "disable", "--now", name])
        unit_path(name).unlink(missing_ok=True)
    _run(["systemctl", "--user", "daemon-reload"])
    print("ken service: removed — run `ken run` in a terminal to start the engine by hand.")
    return 0


def _linux_status() -> int:
    if not unit_path().exists():
        print("ken service: not installed (`ken service install`)")
        return 1
    r = _run(["systemctl", "--user", "is-active", UNIT])
    print(f"ken service: installed, {r.stdout.strip() or 'unknown'} (logs: journalctl --user -u ken)")
    return 0


_ACTIONS = {
    "darwin": {"install": _mac_install, "uninstall": _mac_uninstall, "status": _mac_status},
    "linux": {"install": _linux_install, "uninstall": _linux_uninstall, "status": _linux_status},
}


def main(action: str) -> int:
    actions = _ACTIONS.get(sys.platform)
    if not actions:
        return _err(f"a background service is not supported on {sys.platform}. "
                    "Run `ken run` in a terminal and keep it open.")
    return actions[action]()
