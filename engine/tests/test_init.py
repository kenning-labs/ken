"""`ken init` — the first-run setup. Never calls the real `claude`, and never adds Ken to it."""
from __future__ import annotations

import stat
import subprocess
import sys

import pytest
import yaml

from ken import __main__ as cli
from ken import db


@pytest.fixture
def home(tmp_path, monkeypatch):
    h = tmp_path / "home"
    monkeypatch.setenv("KEN_HOME", str(h))
    monkeypatch.setattr(db, "_DB_PATH", None)
    return h


@pytest.fixture(autouse=True)
def no_real_service(tmp_path, monkeypatch):
    """Enter at the service prompt means yes: keep that install in a tmp HOME, never launchctl."""
    from ken import service
    monkeypatch.setenv("HOME", str(tmp_path / "user"))
    monkeypatch.setattr(service, "_run", lambda cmd: subprocess.CompletedProcess(cmd, 0, "", ""))
    monkeypatch.setattr(service, "_busy", lambda host, port: False)     # never knock on a real port


def _init(monkeypatch, *flags, claude=None):
    """Run `ken init FLAGS` with `claude` on PATH or not; return the exit code."""
    monkeypatch.setattr(cli.shutil, "which", lambda name: claude if name == "claude" else None)
    monkeypatch.setattr(sys, "argv", ["ken", "init", *flags])
    with pytest.raises(SystemExit) as e:
        cli.main()
    return e.value.code


def test_claude_code_writes_private_config_and_db(home, monkeypatch, capsys):
    assert _init(monkeypatch, "--claude-code", claude="/bin/claude") == 0
    cfg = home / "config.yaml"
    assert yaml.safe_load(cfg.read_text())["llm"] == {"provider": "claude-code"}
    assert stat.S_IMODE(cfg.stat().st_mode) == 0o600
    assert stat.S_IMODE(home.stat().st_mode) == 0o700
    assert (home / "ken.db").exists()
    assert "set up my world" in capsys.readouterr().out


def test_api_key_is_written_but_never_printed(home, monkeypatch, capsys):
    assert _init(monkeypatch, "--api-key", "sk-secret-123") == 0
    assert yaml.safe_load((home / "config.yaml").read_text())["llm"]["api_key"] == "sk-secret-123"
    out = capsys.readouterr()
    assert "sk-secret-123" not in out.out + out.err


def test_existing_config_is_not_overwritten(home, monkeypatch, capsys):
    home.mkdir(mode=0o700)
    (home / "config.yaml").write_text("llm:\n  api_key: mine\nhttp:\n  port: 9000\n")
    assert _init(monkeypatch, "--claude-code") == 0
    assert (home / "config.yaml").read_text() == "llm:\n  api_key: mine\nhttp:\n  port: 9000\n"
    assert "already exists" in capsys.readouterr().out


def test_a_new_config_gets_the_local_http_server_with_a_random_token(home, monkeypatch, capsys):
    assert _init(monkeypatch, "--no-model", "--no-service") == 0
    http = yaml.safe_load((home / "config.yaml").read_text())["http"]
    assert http["host"] == "127.0.0.1" and http["port"] == 8765 and len(http["token"]) >= 40
    out = capsys.readouterr()
    assert http["token"] not in out.out + out.err
    assert "127.0.0.1:8765" in out.out and "ken-mcp --http" in out.out


def test_an_older_config_without_http_gets_it_added_and_keeps_its_text(home, monkeypatch, capsys):
    home.mkdir(mode=0o700)
    (home / "config.yaml").write_text("# mine\nllm:\n  api_key: mine")
    assert _init(monkeypatch, "--no-service") == 0
    text = (home / "config.yaml").read_text()
    assert text.startswith("# mine\nllm:\n  api_key: mine\n")
    cfg = yaml.safe_load(text)
    assert cfg["llm"] == {"api_key": "mine"} and cfg["http"]["host"] == "127.0.0.1"
    assert stat.S_IMODE((home / "config.yaml").stat().st_mode) == 0o600
    out = capsys.readouterr()
    assert cfg["http"]["token"] not in out.out + out.err
    first = cfg["http"]["token"]
    assert _init(monkeypatch, "--no-service") == 0           # a second run keeps that token
    assert yaml.safe_load((home / "config.yaml").read_text())["http"]["token"] == first


def test_no_tty_and_no_flag_exits_with_the_flag_hint(home, monkeypatch, capsys):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False, raising=False)
    assert _init(monkeypatch) != 0
    assert "--claude-code" in capsys.readouterr().err
    assert not (home / "config.yaml").exists()


def test_init_never_runs_claude_and_prints_the_connect_command_in_next(home, monkeypatch, capsys):
    def boom(*a, **k):
        raise AssertionError("claude must not run")
    monkeypatch.setattr(subprocess, "run", boom)
    assert _init(monkeypatch, "--claude-code", "--no-service", claude="/bin/claude") == 0
    out = capsys.readouterr().out
    assert "--scope user" not in out
    assert 'Connect Claude Code, in each project folder: claude mcp add --transport http --scope project ken "http://127.0.0.1:8765/mcp?agent=<name>"' in out


def test_version(monkeypatch, capsys):
    from ken import __version__
    monkeypatch.setattr(sys, "argv", ["ken", "--version"])
    with pytest.raises(SystemExit):
        cli.main()
    assert capsys.readouterr().out.strip() == f"ken-engine {__version__}"


def test_pressing_enter_picks_the_openai_key(home, monkeypatch, capsys):
    import getpass
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda prompt="": "")          # Enter at every prompt
    monkeypatch.setattr(getpass, "getpass", lambda prompt="": "sk-typed-456")
    assert _init(monkeypatch, claude="/usr/bin/claude") == 0
    llm = yaml.safe_load((home / "config.yaml").read_text())["llm"]
    assert llm == {"provider": "openai", "api_key": "sk-typed-456"}
    assert "sk-typed-456" not in capsys.readouterr().out


def test_claude_code_without_claude_on_path_writes_nothing(home, monkeypatch, capsys):
    assert _init(monkeypatch, "--claude-code") != 0
    assert "not on PATH" in capsys.readouterr().err
    assert not (home / "config.yaml").exists()


def test_no_model_writes_a_working_config_and_the_db(home, monkeypatch):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False, raising=False)
    assert _init(monkeypatch, "--no-model") == 0
    assert "llm" not in (yaml.safe_load((home / "config.yaml").read_text()) or {})
    assert (home / "ken.db").exists()


def test_menu_choice_no_model(home, monkeypatch):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda prompt="": "4")
    assert _init(monkeypatch) == 0
    assert (home / "config.yaml").exists() and (home / "ken.db").exists()
