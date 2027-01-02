"""The `ken` command: the config helpers, and the arg-parser routing.

`db.configure(tmp_path/…)` ties `config.config_path()` to the temp dir, so each
test reads and writes its own config, never your real ~/.ken one.
"""
import yaml

from ken import config, db
from ken.__main__ import build_parser

# --- config helpers ---------------------------------------------------------

def test_has_api_key_false_when_missing(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    assert config.has_api_key() is False


def test_has_api_key_false_for_placeholder(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    config.config_path().write_text(yaml.safe_dump({"llm": {"api_key": "YOUR_OPENAI_API_KEY"}}))
    assert config.has_api_key() is False





# --- arg-parser routing -----------------------------------------------------

def test_no_subcommand_is_the_engine():
    assert build_parser().parse_args([]).cmd is None      # main() treats None as `run`


def _bare_ken(monkeypatch, tmp_path, tty: bool, app: str | None):
    """Run main() as a bare `ken`, on a temp home; return what it started: ("app", path) or ("engine", None)."""
    import sys

    import ken.__main__ as m

    class Done(Exception):
        pass

    def execv(path, argv):
        raise Done("app", path)

    async def engine(interval):
        raise Done("engine", None)

    db.configure(str(tmp_path / "ken.db"))
    monkeypatch.setattr(sys, "argv", ["ken"])
    for f in ("stdin", "stdout"):
        monkeypatch.setattr(getattr(sys, f), "isatty", lambda: tty)
    monkeypatch.setattr(m, "_tui", lambda: app)
    monkeypatch.setattr(m.os, "execv", execv)
    monkeypatch.setattr(m, "run", engine)
    try:
        m.main()
    except Done as d:
        return d.args
    raise AssertionError("main() started nothing")


def test_bare_ken_in_a_terminal_opens_the_app(monkeypatch, tmp_path):
    assert _bare_ken(monkeypatch, tmp_path, tty=True, app="/opt/ken-tui") == ("app", "/opt/ken-tui")


def test_bare_ken_with_no_terminal_is_the_engine(monkeypatch, tmp_path):
    # scripts, services and pipes that run a bare `ken` keep the engine
    assert _bare_ken(monkeypatch, tmp_path, tty=False, app="/opt/ken-tui") == ("engine", None)


def test_bare_ken_with_no_app_is_the_engine(monkeypatch, tmp_path):
    assert _bare_ken(monkeypatch, tmp_path, tty=True, app=None) == ("engine", None)


def test_cards_and_decide_route():
    assert build_parser().parse_args(["cards"]).cmd == "cards"
    ns = build_parser().parse_args(["decide", "abc", "yes", "--edited", "x"])
    assert (ns.cmd, ns.card_id, ns.answer, ns.edited) == ("decide", "abc", "yes", "x")


def test_run_routes_to_engine():
    assert build_parser().parse_args(["run"]).cmd == "run"


def test_serve_routes_to_engine():
    ns = build_parser().parse_args(["serve"])
    assert ns.cmd == "serve"
    assert ns.interval == 1.0   # serve carries the same engine args as run


# --- cards from the terminal -------------------------------------------------

def test_ken_cards_prints_the_open_cards_and_how_to_answer(tmp_path, capsys):
    import asyncio

    from ken.__main__ import _cmd_cards, _cmd_decide, system_snapshot
    from ken.consent import gate
    from ken.contracts import Proposal
    from ken.conversation import bus
    db.configure(str(tmp_path / "ken.db"))

    async def seed():
        await db.init_db()
        await gate.apply(Proposal(intent="structured:people.jack", content="Jack is my manager"),
                         conversation_id=bus.MAIN, author="ken")
        await gate.apply(Proposal(intent="batch:hydrate", content="Save 1 from slack?",
                                  meta={"items": [{"kind": "people", "name": "Robert", "note": "PM"}]}),
                         conversation_id=bus.MAIN, author="ken")
        return await system_snapshot()
    assert asyncio.run(seed())["counts"]["pending"] == 2
    _cmd_cards()
    out = capsys.readouterr().out
    assert "[Save person] Jack is my manager" in out and "[Save these?] Save 1 from slack?" in out
    assert "   - Robert (person): PM" in out and "ken decide <id> yes|no" in out
    # no engine holds the lock here: decide refuses before it queues anything
    _cmd_decide("abc", "yes", "")
    assert "no engine running" in capsys.readouterr().out
