"""`ken update [--check]`: update this machine to the newest release of Ken.

A release is a `v*` git tag on main. The source is the git clone in ~/src/ken (KEN_SRC).
`ken service install` runs this every hour. The steps: a copy of ken.db (on the Ken server),
the checkout of the tag, `uv tool install`, a new build of ken-tui and ken-net (only those that
are installed), `ken service install` in the mode this machine uses, and a health check. When a
step fails, it goes back to the commit it had and installs that again; the copy of ken.db stays
as it is. A release that failed is not tried again: the next release is. Each run writes one line
to logs/update.log.
"""
from __future__ import annotations

# Every import here, at the top: `uv tool install` replaces this package while the update runs,
# so a late import would load a module of the new release into the old process.
import fcntl
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

from . import __version__, db, service

_HEALTH_S = 30


class Failed(Exception):
    """A step that failed, with its last error line."""


def _clean(text: str) -> str:
    return re.sub(r"//[^/@\s]+@", "//***@", text)        # a token in a clone URL never reaches the log


def _log(msg: str) -> None:
    msg = _clean(msg)
    print(f"ken update: {msg}")
    with service.update_log().open("a") as f:
        f.write(f"{datetime.now():%Y-%m-%d %H:%M} {msg}\n")   # noqa: DTZ005 — local time


def _sh(*cmd: str, cwd: Path | None = None, env: dict | None = None) -> str:
    try:
        r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=900, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise Failed(f"`{' '.join(cmd[:3])}`: {exc}") from exc
    if r.returncode:
        last = (r.stderr.strip() or r.stdout.strip() or str(r.returncode)).splitlines()[-1]
        raise Failed(f"`{' '.join(cmd[:3])}` failed: {last}")
    return r.stdout.strip()


def _git(*args: str) -> str:
    return _sh("git", "-C", str(service.src_dir()), *args)


def _ver(text: str) -> tuple[int, ...] | None:
    m = re.fullmatch(r"v?(\d+(?:\.\d+)*)", text.strip())
    return tuple(int(x) for x in m[1].split(".")) if m else None


def _latest() -> str | None:
    """The newest `v*` tag whose commit is on origin/main, after a fetch. A shallow clone (the
    README clones with --depth 1) gets its full history once: the check needs it."""
    shallow = _git("rev-parse", "--is-shallow-repository") == "true"
    _git("fetch", "--quiet", "--tags", *(["--unshallow"] if shallow else []), "origin")
    for tag in _git("tag", "-l", "v*", "--sort=-v:refname").split():
        on_main = subprocess.run(["git", "-C", str(service.src_dir()), "merge-base", "--is-ancestor",
                                  tag, "origin/main"], capture_output=True, check=False).returncode == 0
        if _ver(tag) and on_main:
            return tag
    return None


def _swap(dest: str, build) -> None:
    """Build to a file next to `dest`, then move it over `dest` in one step."""
    tmp = Path(dest).with_name(f".{Path(dest).name}.new")
    try:
        build(str(tmp))
        tmp.chmod(0o755)
        tmp.replace(dest)
    except OSError as exc:                  # the build made no file
        raise Failed(f"the build of {Path(dest).name}: {exc}") from exc
    finally:
        tmp.unlink(missing_ok=True)


def _install(ref: str, mode: str | None) -> None:
    src = service.src_dir()
    _git("checkout", "--quiet", "--detach", ref)
    _sh("uv", "tool", "install", "--force", f"{src}/engine")
    if tui := shutil.which("ken-tui"):
        _sh("bun", "install", "--frozen-lockfile", cwd=src / "tui")
        _swap(tui, lambda out: _sh("bun", "build", "--compile", "ken.tsx", "--outfile", out, cwd=src / "tui"))
    if net := shutil.which("ken-net"):
        _swap(net, lambda out: _sh("go", "build", "-o", out, ".", cwd=src / "net"))
    if mode:      # the new code writes its own jobs and restarts them; KEN_UPDATING: not the job of this update
        _sh(*service._command(arg="service"), "install", *(["--connect"] if mode == "connect" else []),
            env={**os.environ, "KEN_UPDATING": "1"})


def _up(mode: str) -> bool:
    """connect: ken-net connect listens. server: ken-mcp --http answers (any status below 500: with a
    token it is 401) and the engine holds its lock."""
    if mode == "connect":
        return service._busy("127.0.0.1", 8765)
    if service._http():
        host, port = service.addr()
        req = urllib.request.Request(f"http://{f'[{host}]' if ':' in host else host}:{port}/mcp", data=b"{}",
                                     method="POST", headers={"Content-Type": "application/json"})
        try:
            urllib.request.urlopen(req, timeout=3).close()
        except urllib.error.HTTPError as exc:
            if exc.code >= 500:
                return False
        except (OSError, ValueError):
            return False
    return db.engine_is_running()


def _check(tag: str, mode: str | None) -> None:
    out = _sh(*service._command(arg="--version"))           # "ken-engine 0.2.0"
    if _ver(out.split()[-1] if out else "") != _ver(tag):
        raise Failed(f"`ken --version` says {out!r}, not {tag[1:]}")
    if not mode:
        return
    for _ in range(_HEALTH_S):
        if _up(mode):
            return
        time.sleep(1)
    raise Failed(f"the health check failed for {_HEALTH_S} s")


def _backup(tag: str) -> Path | None:
    """A copy of ken.db before the install (the Ken server only): the newest 3 are kept."""
    if not db.db_path().exists():
        return None
    out = db.db_path().parent / "backups" / f"ken-update-{datetime.now():%Y-%m-%d-%H%M}-{tag}.db"  # noqa: DTZ005
    return db.copy_db(out, "ken-update-*.db", 3)


def _update(check: bool) -> int:
    tag, have = _latest(), __version__
    if tag is None or (_ver(have) or ()) >= _ver(tag):
        print(f"ken update: up to date ({have})") if check else _log(f"up to date ({have})")
        return 0
    failed = db.home_dir() / "update-failed"
    if failed.exists() and failed.read_text().strip() == tag:
        msg = f"{tag} failed before: it waits for the next release (to try it again: rm {failed})"
        print(f"ken update: {msg}") if check else _log(msg)
        return 0
    if check:
        print(f"ken update: {have} -> {tag[1:]} ({tag}) is ready: `ken update` installs it")
        return 0
    mode, prev = service.installed_mode(), _git("rev-parse", "HEAD")
    backup = _backup(tag)
    kept = f"; ken.db before it: {backup}" if backup else ""
    try:
        _install(tag, mode)
        _check(tag, mode)
    except Failed as exc:
        failed.write_text(tag + "\n")
        try:
            _install(prev, mode)
        except Failed as again:
            _log(f"{have} -> {tag[1:]} failed: {exc}. The rollback to {prev[:8]} failed too: {again}. "
                 f"Install by hand (README.md, Update){kept}")
            return 1
        _log(f"{have} -> {tag[1:]} failed: {exc}. Rolled back to {prev[:8]} ({have}){kept}")
        return 1
    failed.unlink(missing_ok=True)
    _log(f"updated {have} -> {tag[1:]}{kept}")
    return 0


def main(check: bool = False) -> int:
    src = service.src_dir()
    if not (src / ".git").exists():
        print(f"ken update: no git clone of Ken in {src}. Clone it there (README.md) or set KEN_SRC.",
              file=sys.stderr)
        return 2
    service._mkdirs()
    with (db.home_dir() / "update.lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("ken update: another update runs now")
            return 0
        try:
            return _update(check)
        except Failed as exc:                 # the fetch (offline?) or the checkout: nothing changed
            print(f"ken update: {_clean(str(exc))}") if check else _log(f"error: {exc}")
            return 1
