"""`ken update` follows the releases: `v*` tags on main. A real git repo in tmp (a bare "origin",
and a shallow clone of it as the source, as the README clones), fake uv, bun, go and ken on PATH,
and a tmp KEN_HOME. The service install and the health check are fakes: never launchctl,
systemctl or a port."""
from __future__ import annotations

import os
import shutil
import sqlite3
import subprocess

import pytest

from ken import db, service, update

_FAKES = {
    # uv installs the VERSION of the checked-out source; `ken --version` says it
    "uv": 'echo "uv $*" >> "$CALLS"\ncp "${4%/engine*}/VERSION" "$STATE/installed"\n',
    "ken": 'case "$1" in\n  --version) echo "ken-engine $(cat "$STATE/installed")" ;;\n'
           '  *) echo "ken $* KEN_UPDATING=$KEN_UPDATING" >> "$CALLS" ;;\nesac\n',
    "bun": 'echo "bun $*" >> "$CALLS"\n[ "$1" = build ] && echo "tui $(cat ../VERSION)" > "$5"\nexit 0\n',
    "go": 'echo "go $*" >> "$CALLS"\necho "net $(cat ../VERSION)" > "$3"\n',
}


def _git(*args) -> str:
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *map(str, args)],
                          capture_output=True, text=True, check=True).stdout.strip()


def _release(work, version, on_main=True):
    """Commit VERSION and tag it v<version>: on main, or on a side branch that main never gets."""
    if not on_main:
        _git("-C", work, "checkout", "-q", "-B", "side")
    (work / "VERSION").write_text(version)
    _git("-C", work, "add", "-A")
    _git("-C", work, "commit", "-qm", version)
    _git("-C", work, "tag", f"v{version}")
    _git("-C", work, "push", "-q", "origin", *(["main"] if on_main else []), f"v{version}")
    if not on_main:
        _git("-C", work, "checkout", "-q", "main")


@pytest.fixture
def ken(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)       # no signing or hooks of the developer's git
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    origin, work, src = tmp_path / "origin.git", tmp_path / "work", tmp_path / "src"
    _git("init", "-q", "--bare", "-b", "main", origin)
    _git("clone", "-q", origin, work)
    for d in ("tui", "net"):
        (work / d).mkdir()
        (work / d / ".keep").write_text("")
    _release(work, "0.1.0")
    _git("clone", "-q", "--depth", "1", f"file://{origin}", src)
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    for name, body in _FAKES.items():
        (bin_ / name).write_text("#!/bin/sh\n" + body)
        (bin_ / name).chmod(0o755)
    for name in ("ken-tui", "ken-net"):                          # installed: so they are built again
        (bin_ / name).write_text("0.1.0\n")
        (bin_ / name).chmod(0o755)
    state = tmp_path / "state"
    state.mkdir()
    (state / "installed").write_text("0.1.0")
    home = tmp_path / "kenhome"
    git = os.path.dirname(shutil.which("git"))                  # PATH: the fakes, git and sh, nothing of this machine
    for k, v in {"PATH": f"{bin_}:{git}:/usr/bin:/bin", "KEN_SRC": str(src), "KEN_HOME": str(home),
                 "CALLS": str(tmp_path / "calls"), "STATE": str(state)}.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setattr(db, "_DB_PATH", None)
    monkeypatch.setattr(update, "__version__", "0.1.0")        # what runs now
    monkeypatch.setattr(service, "installed_mode", lambda: "server")
    monkeypatch.setattr(update, "_up", lambda mode: True)
    monkeypatch.setattr(update.time, "sleep", lambda s: None)
    return {"work": work, "src": src, "bin": bin_, "home": home, "tmp": tmp_path, "state": state}


def _calls(ken) -> list[str]:
    f = ken["tmp"] / "calls"
    return f.read_text().splitlines() if f.exists() else []


def _log(ken) -> str:
    return (ken["home"] / "logs" / "update.log").read_text()


def _head(ken) -> str:
    return _git("-C", ken["src"], "rev-parse", "HEAD")


def test_up_to_date_changes_nothing(ken):
    assert update.main() == 0
    assert _calls(ken) == []
    assert "up to date (0.1.0)" in _log(ken)


def test_a_new_release_on_main_is_installed(ken):
    db.db_path()                                                 # the Ken server: it has a ken.db
    sqlite3.connect(db.db_path()).execute("CREATE TABLE t (x)").connection.close()
    _release(ken["work"], "0.2.0")
    _release(ken["work"], "0.3.0", on_main=False)                # newer, but not on main: skipped
    assert update.main() == 0
    assert _head(ken) == _git("-C", ken["src"], "rev-parse", "v0.2.0^{commit}")
    assert (ken["state"] / "installed").read_text() == "0.2.0"
    src, bin_ = ken["src"], ken["bin"]
    assert _calls(ken) == [
        f"uv tool install --force {src}/engine",
        "bun install --frozen-lockfile",
        f"bun build --compile ken.tsx --outfile {bin_}/.ken-tui.new",
        f"go build -o {bin_}/.ken-net.new .",
        "ken service install KEN_UPDATING=1"]
    assert (bin_ / "ken-tui").read_text() == "tui 0.2.0\n" and (bin_ / "ken-net").read_text() == "net 0.2.0\n"
    assert not list(bin_.glob(".*.new"))
    backups = list((ken["home"] / "backups").glob("ken-update-*-v0.2.0.db"))
    assert len(backups) == 1 and f"updated 0.1.0 -> 0.2.0; ken.db before it: {backups[0]}" in _log(ken)


def test_a_connect_machine_has_no_db_and_installs_with_connect(ken, monkeypatch):
    monkeypatch.setattr(service, "installed_mode", lambda: "connect")
    _release(ken["work"], "0.2.0")
    assert update.main() == 0
    assert _calls(ken)[-1] == "ken service install --connect KEN_UPDATING=1"
    assert not (ken["home"] / "backups").exists()


def test_a_failed_health_check_rolls_back_and_skips_that_release(ken, monkeypatch):
    prev = _head(ken)
    db.db_path()
    sqlite3.connect(db.db_path()).execute("CREATE TABLE t (x)").connection.close()
    monkeypatch.setattr(update, "_up", lambda mode: False)
    _release(ken["work"], "0.2.0")
    assert update.main() == 1
    assert _head(ken) == prev
    assert (ken["state"] / "installed").read_text() == "0.1.0"
    assert (ken["bin"] / "ken-tui").read_text() == "tui 0.1.0\n"
    assert _calls(ken).count("ken service install KEN_UPDATING=1") == 2      # the release, then the rollback
    log = _log(ken)
    assert "0.1.0 -> 0.2.0 failed: the health check failed for 30 s. Rolled back to" in log
    assert "ken.db before it:" in log and (ken["home"] / "update-failed").read_text() == "v0.2.0\n"

    calls = len(_calls(ken))
    assert update.main() == 0                                            # the next hour: not again
    assert len(_calls(ken)) == calls and "v0.2.0 failed before" in _log(ken)

    monkeypatch.setattr(update, "_up", lambda mode: True)
    _release(ken["work"], "0.3.0")                                       # the next release: tried
    assert update.main() == 0
    assert (ken["state"] / "installed").read_text() == "0.3.0"
    assert not (ken["home"] / "update-failed").exists()


def test_a_release_whose_version_is_not_its_tag_rolls_back(ken):
    _release(ken["work"], "0.2.0")
    (ken["work"] / "VERSION").write_text("0.2.0")                         # v0.2.1 forgot the version bump
    (ken["work"] / "x").write_text("x")
    _git("-C", ken["work"], "add", "-A")
    _git("-C", ken["work"], "commit", "-qm", "x")
    _git("-C", ken["work"], "tag", "v0.2.1")
    _git("-C", ken["work"], "push", "-q", "origin", "main", "v0.2.1")
    assert update.main() == 1
    assert "`ken --version` says 'ken-engine 0.2.0', not 0.2.1" in _log(ken)


def test_check_only_says_what_it_would_do(ken, capsys):
    prev = _head(ken)
    _release(ken["work"], "0.2.0")
    assert update.main(check=True) == 0
    assert "0.1.0 -> 0.2.0 (v0.2.0) is ready" in capsys.readouterr().out
    assert _calls(ken) == [] and _head(ken) == prev
    assert not (ken["home"] / "logs" / "update.log").exists()


def test_no_clone_is_one_clear_line(ken, monkeypatch, capsys):
    monkeypatch.setenv("KEN_SRC", str(ken["tmp"] / "nothing"))
    assert update.main() == 2
    assert "no git clone of Ken in" in capsys.readouterr().err


def test_a_token_in_the_clone_url_never_reaches_the_log():
    assert update._clean("fatal: https://x:tok@github.com/k/ken") == "fatal: https://***@github.com/k/ken"


def test_update_parses():
    from ken import __main__ as cli
    assert cli.build_parser().parse_args(["update", "--check"]).check is True
