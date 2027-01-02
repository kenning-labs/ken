"""`ken service` — the background engine. Writes into a tmp HOME and never runs the
real launchctl/systemctl: every external command goes through `service._run`."""
from __future__ import annotations

import plistlib
import socket
import subprocess
import sys

import pytest

from ken import __main__ as cli
from ken import db, service

_BUSY = service._busy


@pytest.fixture
def env(tmp_path, monkeypatch):
    """A tmp HOME + KEN_HOME with a config (Ken is set up), and a recording fake runner."""
    monkeypatch.setenv("HOME", str(tmp_path / "user"))
    ken_home = tmp_path / "kenhome"
    ken_home.mkdir(mode=0o700)
    (ken_home / "config.yaml").write_text("llm: {}\n")
    monkeypatch.setenv("KEN_HOME", str(ken_home))
    monkeypatch.setattr(db, "_DB_PATH", None)
    monkeypatch.setattr(service.shutil, "which", lambda name: {
        "claude": "/opt/claude/bin/claude", "ken": "/opt/uv/bin/ken", "ken-mcp": "/opt/uv/bin/ken-mcp"}.get(name))
    monkeypatch.setattr(service, "_busy", lambda host, port: False)     # never knock on a real port
    calls = []

    def fake_run(cmd):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(service, "_run", fake_run)
    return {"home": tmp_path / "user", "ken": ken_home, "calls": calls}


def _with_http(env, port=8765):
    (env["ken"] / "config.yaml").write_text(f"llm: {{}}\nhttp:\n  host: 127.0.0.1\n  port: {port}\n  token: t\n")


def _mac(monkeypatch):
    monkeypatch.setattr(service.sys, "platform", "darwin")


def _linux(monkeypatch):
    monkeypatch.setattr(service.sys, "platform", "linux")


def test_mac_install_writes_the_plist_and_bootstraps(env, monkeypatch):
    _mac(monkeypatch)
    assert service.main("install") == 0
    plist = env["home"] / "Library/LaunchAgents/com.kenninglabs.ken.plist"
    p = plistlib.loads(plist.read_bytes())
    assert p["Label"] == "com.kenninglabs.ken"
    assert p["ProgramArguments"] == ["/opt/uv/bin/ken", "run"]
    assert p["RunAtLoad"] is True and p["KeepAlive"] is True
    assert p["EnvironmentVariables"]["KEN_HOME"] == str(env["ken"].resolve())
    assert "/opt/claude/bin" in p["EnvironmentVariables"]["PATH"].split(":")
    log = str(env["ken"].resolve() / "logs" / "engine.log")
    assert p["StandardOutPath"] == log and p["StandardErrorPath"] == log
    assert (env["ken"] / "logs").is_dir()
    uid = service.os.getuid()
    assert env["calls"][-1] == ["launchctl", "bootstrap", f"gui/{uid}", str(plist)]
    assert ["launchctl", "bootout", f"gui/{uid}/com.kenninglabs.ken"] in env["calls"]


def _bootstrap_fails(env, monkeypatch, times):
    """bootstrap fails `times` times with launchd's "5: Input/output error" (the old job has not exited yet)."""
    left = [times]

    def fake_run(cmd):
        env["calls"].append(cmd)
        if cmd[1] == "bootstrap" and left[0] > 0:
            left[0] -= 1
            return subprocess.CompletedProcess(cmd, 5, "", "Bootstrap failed: 5: Input/output error")
        return subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(service, "_run", fake_run)
    monkeypatch.setattr(service.time, "sleep", lambda s: None)


def test_mac_install_waits_for_the_old_job_to_exit(env, monkeypatch):
    _mac(monkeypatch)
    _with_http(env)
    _bootstrap_fails(env, monkeypatch, 2)
    assert service.main("install") == 0
    boots = [c[-1] for c in env["calls"] if c[1] == "bootstrap"]
    assert [b.rsplit("/", 1)[-1] for b in boots] == ["com.kenninglabs.ken.plist"] * 3 + ["com.kenninglabs.ken-mcp.plist"]


def test_mac_install_gives_up_after_10_s(env, monkeypatch, capsys):
    _mac(monkeypatch)
    _bootstrap_fails(env, monkeypatch, 99)
    assert service.main("install") == 2
    assert sum(c[1] == "bootstrap" for c in env["calls"]) == 20
    assert "Bootstrap failed: 5" in capsys.readouterr().err


def test_without_a_ken_script_it_falls_back_to_this_python(env, monkeypatch):
    _mac(monkeypatch)
    monkeypatch.setattr(service.shutil, "which", lambda name: None)
    assert service.main("install") == 0
    p = plistlib.loads((env["home"] / "Library/LaunchAgents/com.kenninglabs.ken.plist").read_bytes())
    assert p["ProgramArguments"] == [sys.executable, "-m", "ken", "run"]


def test_mac_uninstall_boots_out_and_removes_the_plist(env, monkeypatch):
    _mac(monkeypatch)
    service.main("install")
    env["calls"].clear()
    assert service.main("uninstall") == 0
    assert not (env["home"] / "Library/LaunchAgents/com.kenninglabs.ken.plist").exists()
    uid = service.os.getuid()
    assert env["calls"] == [["launchctl", "bootout", f"gui/{uid}/com.kenninglabs.ken"],
                            ["launchctl", "bootout", f"gui/{uid}/com.kenninglabs.ken-mcp"],
                            ["launchctl", "bootout", f"gui/{uid}/com.kenninglabs.ken-net"],
                            ["launchctl", "bootout", f"gui/{uid}/com.kenninglabs.ken-update"]]


def test_mac_install_with_http_adds_the_mcp_job(env, monkeypatch, capsys):
    _mac(monkeypatch)
    _with_http(env)
    assert service.main("install") == 0
    agents = env["home"] / "Library/LaunchAgents"
    p = plistlib.loads((agents / "com.kenninglabs.ken-mcp.plist").read_bytes())
    assert p["Label"] == "com.kenninglabs.ken-mcp"
    assert p["ProgramArguments"] == ["/opt/uv/bin/ken-mcp", "--http"]
    assert p["RunAtLoad"] is True and p["KeepAlive"] is True
    assert p["EnvironmentVariables"]["KEN_HOME"] == str(env["ken"].resolve())
    log = str(env["ken"].resolve() / "logs" / "mcp.log")
    assert p["StandardOutPath"] == log and p["StandardErrorPath"] == log
    assert "token" not in str(p) and "t\n" not in (agents / "com.kenninglabs.ken-mcp.plist").read_text()
    uid = service.os.getuid()
    assert env["calls"][-2:] == [["launchctl", "bootout", f"gui/{uid}/com.kenninglabs.ken-mcp"],
                                 ["launchctl", "bootstrap", f"gui/{uid}", str(agents / "com.kenninglabs.ken-mcp.plist")]]
    assert ["launchctl", "bootstrap", f"gui/{uid}", str(agents / "com.kenninglabs.ken.plist")] in env["calls"]
    assert "ken-mcp --http runs now" in capsys.readouterr().out
    env["calls"].clear()
    assert service.main("uninstall") == 0
    assert not list(agents.iterdir())


def test_without_a_ken_mcp_script_the_mcp_job_runs_this_python(env, monkeypatch):
    _mac(monkeypatch)
    _with_http(env)
    monkeypatch.setattr(service.shutil, "which", lambda name: None)
    assert service.main("install") == 0
    p = plistlib.loads((env["home"] / "Library/LaunchAgents/com.kenninglabs.ken-mcp.plist").read_bytes())
    assert p["ProgramArguments"] == [sys.executable, "-m", "ken.mcp_server", "--http"]


def test_install_refuses_while_a_terminal_ken_mcp_holds_the_port(env, monkeypatch, capsys):
    _mac(monkeypatch)
    monkeypatch.setattr(service, "_busy", _BUSY)
    with socket.socket() as s:            # a server on a free port, as `ken-mcp --http` in a terminal
        s.bind(("127.0.0.1", 0))
        s.listen()
        _with_http(env, s.getsockname()[1])
        assert service.main("install") == 2
    assert "in use" in capsys.readouterr().err
    assert env["calls"] == [] and not (env["home"] / "Library/LaunchAgents").exists()


def test_mac_status_shows_the_pid_and_the_last_log_line(env, monkeypatch, capsys):
    _mac(monkeypatch)
    service.main("install")
    (env["ken"] / "logs" / "engine.log").write_text("ken: data in x\nken engine: ticking every 1.0s\n")
    monkeypatch.setattr(service, "_run", lambda cmd: subprocess.CompletedProcess(
        cmd, 0, '{\n\t"PID" = 4242;\n\t"Label" = "com.kenninglabs.ken";\n};\n', ""))
    assert service.main("status") == 0
    out = capsys.readouterr().out
    assert "4242" in out and "ticking every 1.0s" in out


def test_linux_install_writes_the_unit_and_enables_it(env, monkeypatch, capsys):
    _linux(monkeypatch)
    assert service.main("install") == 0
    unit = (env["home"] / ".config/systemd/user/ken.service").read_text()
    assert "ExecStart=/opt/uv/bin/ken run" in unit
    assert f"Environment=KEN_HOME={env['ken'].resolve()}" in unit
    assert "Restart=on-failure" in unit and "RestartSec=5" in unit and "WantedBy=default.target" in unit
    assert env["calls"] == [["systemctl", "--user", "daemon-reload"],
                            ["systemctl", "--user", "enable", "ken.service"],
                            ["systemctl", "--user", "restart", "ken.service"]]
    assert "loginctl enable-linger" in capsys.readouterr().out


def test_linux_uninstall_disables_and_removes_the_unit(env, monkeypatch):
    _linux(monkeypatch)
    service.main("install")
    env["calls"].clear()
    assert service.main("uninstall") == 0
    assert not (env["home"] / ".config/systemd/user/ken.service").exists()
    assert env["calls"] == [["systemctl", "--user", "disable", "--now", "ken.service"],
                            ["systemctl", "--user", "disable", "--now", "ken-mcp.service"],
                            ["systemctl", "--user", "disable", "--now", "ken-net.service"],
                            ["systemctl", "--user", "disable", "--now", "ken-update.timer"],
                            ["systemctl", "--user", "disable", "--now", "ken-update.service"],
                            ["systemctl", "--user", "daemon-reload"]]


def test_linux_install_with_http_adds_the_mcp_unit(env, monkeypatch):
    _linux(monkeypatch)
    _with_http(env)
    assert service.main("install") == 0
    unit = (env["home"] / ".config/systemd/user/ken-mcp.service").read_text()
    assert "ExecStart=/opt/uv/bin/ken-mcp --http" in unit and "Restart=on-failure" in unit
    assert env["calls"][-1] == ["systemctl", "--user", "restart", "ken.service", "ken-mcp.service"]


def test_install_refuses_before_ken_init(env, monkeypatch, capsys):
    _mac(monkeypatch)
    (env["ken"] / "config.yaml").unlink()
    assert service.main("install") == 2
    assert "ken init" in capsys.readouterr().err
    assert env["calls"] == []


def test_install_refuses_while_a_terminal_engine_runs(env, monkeypatch, capsys):
    _mac(monkeypatch)
    monkeypatch.setattr(service.db, "engine_is_running", lambda: True)
    assert service.main("install") == 2
    assert "stop" in capsys.readouterr().err.lower()
    assert env["calls"] == []


def test_unsupported_os(env, monkeypatch, capsys):
    monkeypatch.setattr(service.sys, "platform", "win32")
    assert service.main("install") == 2
    assert "not supported" in capsys.readouterr().err
    assert env["calls"] == []


def test_service_parses():
    assert cli.build_parser().parse_args(["service", "status"]).action == "status"
    assert cli.build_parser().parse_args(["service", "install", "--connect"]).connect is True


# ── ken-net: Ken on the tailnet ──────────────────────────────────────────────

_LINK = 'ken-net: to add "ken" to your tailnet, open this link and log in:\n\n    https://login.tailscale.com/a/abc\n'


def _ken_net(env, monkeypatch, says=""):
    """ken-net on PATH; when launchd/systemd starts it, it writes `says` to its log."""
    monkeypatch.setattr(service.shutil, "which", lambda name: {
        "ken": "/opt/uv/bin/ken", "ken-mcp": "/opt/uv/bin/ken-mcp", "ken-net": "/opt/go/bin/ken-net"}.get(name))
    monkeypatch.setattr(service.time, "sleep", lambda s: None)

    def fake_run(cmd):
        env["calls"].append(cmd)
        if "ken-net" in cmd[-1] and cmd[1] in ("bootstrap", "enable"):
            with open(env["ken"].resolve() / "logs" / "net.log", "a") as f:
                f.write(says)
        return subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(service, "_run", fake_run)


def test_mac_install_adds_ken_net_serve_and_prints_its_login_link(env, monkeypatch, capsys):
    _mac(monkeypatch)
    _with_http(env)
    (env["ken"] / "logs").mkdir()
    (env["ken"] / "logs" / "net.log").write_text(      # an old run: not this install
        "ken-net: https://ken.old.ts.net/mcp goes to http://127.0.0.1:8765, for the devices of a@b\n")
    _ken_net(env, monkeypatch, _LINK)
    assert service.main("install") == 0
    agents = env["home"] / "Library/LaunchAgents"
    p = plistlib.loads((agents / "com.kenninglabs.ken-net.plist").read_bytes())
    assert p["ProgramArguments"] == ["/opt/go/bin/ken-net", "serve"]
    assert p["KeepAlive"] is True and p["EnvironmentVariables"]["KEN_HOME"] == str(env["ken"].resolve())
    assert p["StandardOutPath"] == str(env["ken"].resolve() / "logs" / "net.log")
    assert "ken-net: log in once: https://login.tailscale.com/a/abc" in capsys.readouterr().out
    assert service.main("uninstall") == 0
    assert not list(agents.iterdir())


def test_no_ken_net_on_path_no_ken_net_job(env, monkeypatch, capsys):
    _mac(monkeypatch)
    _with_http(env)
    assert service.main("install") == 0
    assert not (env["home"] / "Library/LaunchAgents/com.kenninglabs.ken-net.plist").exists()
    assert "no ken-net on PATH" in capsys.readouterr().out


def test_connect_installs_only_ken_net_connect(env, monkeypatch, capsys):
    _mac(monkeypatch)
    ken_home = env["ken"].parent / "new-machine" / ".ken"      # no config.yaml, no folder yet
    monkeypatch.setenv("KEN_HOME", str(ken_home))
    env["ken"] = ken_home
    _ken_net(env, monkeypatch, "ken-net: use http://127.0.0.1:8765/mcp: it goes to https://ken.x.ts.net/mcp\n")
    assert service.main("install", connect=True) == 0
    agents = env["home"] / "Library/LaunchAgents"
    assert [f.name for f in agents.iterdir()] == ["com.kenninglabs.ken-net.plist"]
    p = plistlib.loads((agents / "com.kenninglabs.ken-net.plist").read_bytes())
    assert p["ProgramArguments"] == ["/opt/go/bin/ken-net", "connect"]
    assert {c[1] for c in env["calls"]} == {"bootout", "bootstrap"} and all("ken-net" in c[-1] for c in env["calls"])
    assert (ken_home / "logs").stat().st_mode & 0o777 == 0o700
    assert "ken-net: ready. use http://127.0.0.1:8765/mcp" in capsys.readouterr().out
    monkeypatch.setattr(service, "_run", lambda cmd: subprocess.CompletedProcess(cmd, 0, '"PID" = 7;', ""))
    assert service.main("status") == 0
    assert "ken-net, running (pid 7)" in capsys.readouterr().out


def test_connect_without_ken_net_exits_2(env, monkeypatch, capsys):
    _mac(monkeypatch)
    (env["ken"] / "config.yaml").unlink()
    assert service.main("install", connect=True) == 2
    assert "ken-net is not on PATH" in capsys.readouterr().err
    assert env["calls"] == []


def test_linux_connect_writes_one_unit_with_a_log_file(env, monkeypatch, capsys):
    _linux(monkeypatch)
    _ken_net(env, monkeypatch)                          # it writes nothing: install stops waiting after 15 s
    assert service.main("install", connect=True) == 0
    units = env["home"] / ".config/systemd/user"
    assert [f.name for f in units.iterdir()] == ["ken-net.service"]
    unit = (units / "ken-net.service").read_text()
    log = env["ken"].resolve() / "logs" / "net.log"
    assert "ExecStart=/opt/go/bin/ken-net connect" in unit and f"StandardOutput=append:{log}" in unit
    assert env["calls"][-1] == ["systemctl", "--user", "restart", "ken-net.service"]
    assert "not ready after 15 s" in capsys.readouterr().out


# ── `ken init` offers the service as its last step ───────────────────────────

def _init(monkeypatch, *flags):
    monkeypatch.setattr(sys, "argv", ["ken", "init", "--no-model", "--no-claude", *flags])
    with pytest.raises(SystemExit) as e:
        cli.main()
    return e.value.code


def test_init_service_flag_installs_without_asking(env, monkeypatch, capsys):
    _mac(monkeypatch)
    monkeypatch.setattr("builtins.input", lambda prompt="": pytest.fail("must not ask"))
    assert _init(monkeypatch, "--service") == 0
    assert (env["home"] / "Library/LaunchAgents/com.kenninglabs.ken.plist").exists()
    assert "keep it running" not in capsys.readouterr().out


def test_init_no_service_flag_skips(env, monkeypatch, capsys):
    _mac(monkeypatch)
    assert _init(monkeypatch, "--no-service") == 0
    assert env["calls"] == []
    assert "keep it running" in capsys.readouterr().out


def test_init_without_a_tty_prints_the_command(env, monkeypatch, capsys):
    _mac(monkeypatch)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False, raising=False)
    assert _init(monkeypatch) == 0
    assert env["calls"] == []
    assert "ken service install" in capsys.readouterr().out


def test_init_enter_on_a_tty_installs(env, monkeypatch):
    _mac(monkeypatch)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda prompt="": "")
    assert _init(monkeypatch) == 0
    assert env["calls"][-1][:2] == ["launchctl", "bootstrap"]


# ── ken update: one more job, every hour, when the git clone is there ────────

def _clone_and_tools(env, monkeypatch):
    (env["home"] / "src/ken/.git").mkdir(parents=True)
    monkeypatch.setattr(service.shutil, "which", lambda name: {
        "claude": "/opt/claude/bin/claude", "ken": "/opt/uv/bin/ken", "ken-mcp": "/opt/uv/bin/ken-mcp",
        "git": "/opt/git/bin/git", "uv": "/opt/uv/bin/uv", "bun": "/opt/bun/bin/bun", "go": "/opt/go/bin/go"}.get(name))


def test_mac_install_adds_the_hourly_update_job(env, monkeypatch, capsys):
    _mac(monkeypatch)
    _clone_and_tools(env, monkeypatch)
    assert service.main("install") == 0
    p = plistlib.loads((env["home"] / "Library/LaunchAgents/com.kenninglabs.ken-update.plist").read_bytes())
    assert p["ProgramArguments"] == ["/opt/uv/bin/ken", "update"]
    assert p["StartInterval"] == 3600 and "KeepAlive" not in p and "RunAtLoad" not in p
    path = p["EnvironmentVariables"]["PATH"].split(":")
    assert {"/opt/claude/bin", "/opt/uv/bin", "/opt/git/bin", "/opt/bun/bin", "/opt/go/bin", "/usr/bin"} <= set(path)
    assert p["EnvironmentVariables"]["KEN_HOME"] == str(env["ken"].resolve())
    assert p["EnvironmentVariables"]["KEN_SRC"] == str((env["home"] / "src/ken").resolve())
    log = env["ken"].resolve() / "logs" / "update.log"
    assert p["StandardErrorPath"] == str(log) and p["StandardOutPath"] == "/dev/null"
    assert "ken update runs every hour" in capsys.readouterr().out
    log.write_text("2027-01-02 14:00 up to date (0.2.0)\n")
    monkeypatch.setattr(service, "_run", lambda cmd: subprocess.CompletedProcess(cmd, 0, "{}", ""))
    assert service.main("status") == 0
    out = capsys.readouterr().out
    assert "ken update, waits for its next hourly run" in out and "up to date (0.2.0)" in out


def test_connect_installs_the_update_job_too(env, monkeypatch):
    _mac(monkeypatch)
    _ken_net(env, monkeypatch, "ken-net: use http://127.0.0.1:8765/mcp: it goes to https://ken.x.ts.net/mcp\n")
    (env["home"] / "src/ken/.git").mkdir(parents=True)
    assert service.main("install", connect=True) == 0
    assert sorted(f.name for f in (env["home"] / "Library/LaunchAgents").iterdir()) == [
        "com.kenninglabs.ken-net.plist", "com.kenninglabs.ken-update.plist"]
    assert service.installed_mode() == "connect"


def test_an_install_that_ken_update_runs_leaves_the_update_job_alone(env, monkeypatch):
    _mac(monkeypatch)
    _clone_and_tools(env, monkeypatch)
    monkeypatch.setenv("KEN_UPDATING", "1")             # a bootout of that job would stop the update
    assert service.main("install") == 0
    assert not (env["home"] / "Library/LaunchAgents/com.kenninglabs.ken-update.plist").exists()
    assert not any("ken-update" in c[-1] for c in env["calls"])
    assert service.installed_mode() == "server"


def test_linux_install_adds_the_update_timer(env, monkeypatch):
    _linux(monkeypatch)
    _clone_and_tools(env, monkeypatch)
    assert service.main("install") == 0
    units = env["home"] / ".config/systemd/user"
    timer = (units / "ken-update.timer").read_text()
    assert "OnCalendar=hourly" in timer and "Persistent=true" in timer and "WantedBy=timers.target" in timer
    unit = (units / "ken-update.service").read_text()
    assert "Type=oneshot" in unit and "ExecStart=/opt/uv/bin/ken update" in unit and "/opt/go/bin" in unit
    assert f"StandardError=append:{env['ken'].resolve() / 'logs' / 'update.log'}" in unit
    assert env["calls"][-1] == ["systemctl", "--user", "restart", "ken.service", "ken-update.timer"]


def test_no_clone_no_update_job(env, monkeypatch):
    _mac(monkeypatch)
    assert service.installed_mode() is None
    assert service.main("install") == 0
    assert not (env["home"] / "Library/LaunchAgents/com.kenninglabs.ken-update.plist").exists()
