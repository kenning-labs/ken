"""db.backup_daily: one copy of ken.db a day, the newest 7 kept."""
import sqlite3

from ken import db


def test_one_copy_a_day_and_the_newest_7_kept(tmp_path, monkeypatch):
    src = tmp_path / "ken.db"
    with sqlite3.connect(src) as c:
        c.execute("create table t (x)")
        c.execute("insert into t values (1)")
    monkeypatch.setattr(db, "_DB_PATH", src)
    backups = tmp_path / "backups"
    backups.mkdir()
    for day in range(1, 9):                                   # 8 older copies
        (backups / f"ken-daily-2000-01-0{day}.db").write_bytes(b"")
    (backups / "ken-before-upgrade.db").write_bytes(b"")      # a copy by hand stays

    out = db.backup_daily()
    assert out is not None and out.stat().st_mode & 0o777 == 0o600
    assert sqlite3.connect(out).execute("select x from t").fetchall() == [(1,)]
    assert db.backup_daily() is None                          # today's copy is there
    daily = sorted(p.name for p in backups.glob("ken-daily-*.db"))
    assert len(daily) == 7 and daily[-1] == out.name and "ken-daily-2000-01-01.db" not in daily
    assert (backups / "ken-before-upgrade.db").exists()
    assert not list(backups.glob("*.tmp"))


def test_no_database_no_copy(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "_DB_PATH", tmp_path / "ken.db")
    assert db.backup_daily() is None
    assert not (tmp_path / "backups").exists()
