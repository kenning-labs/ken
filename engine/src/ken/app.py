"""Composition root and runner — the one long-lived process. (ARCHITECTURE.md)

`build_engine` wires the running app: the engine with its own model, judge and ranker.
`run` drives `tick()` on an interval — pump the inbox, then the time-driven work —
forever. An interface (the CLI) is a *separate* process on the same
SQLite file; it never imports this.
"""
from __future__ import annotations

import asyncio
import logging
from urllib.parse import urlparse

from . import config, db
from .consent.judge import DecisionsJudge, FallbackJudge, LlmJudge
from .decisions import build_decisions
from .engine import Engine
from .llm import build_llm, resolve_model


def build_engine() -> Engine:
    """The engine with its own model, judge and ranker, from config.

    The judge runs on the FAST tier; with no key its LLM is None, so the gate applies directly
    (a self-hoster with no key still runs). OpenAI Decisions is on by default with an OpenAI key
    (`decisions.enabled: false` turns it off; `decisions.provider: jev` = TypeSafe Jev): it is
    then the PRIMARY judge, and the LLM judge answers only when it fails. reconcile() reads on the REASONING tier (override key ``Assistant``)."""
    llm_cfg = config.section("llm")
    eng = Engine()
    judge_llm = build_llm(llm_cfg, model=resolve_model(llm_cfg, tier="fast", agent="Judge"))
    judge = LlmJudge(judge_llm) if judge_llm is not None else None
    decisions = build_decisions(config.section("decisions"), llm_cfg)
    if decisions is not None:
        dj = DecisionsJudge(decisions)
        judge = FallbackJudge(dj, judge) if judge is not None else dj
    eng.judge = judge
    eng.llm = reasoning_llm("Assistant")
    return eng


def reasoning_llm(agent: str):
    """The reasoning-tier model for `agent` (its `llm.overrides` key), or None with no key. Many
    chat-style hosts reject reasoning_effort; the responses API and DeepSeek take it."""
    llm_cfg = config.section("llm")
    chat = str(llm_cfg.get("api_style") or "responses") == "chat"
    takes = not chat or urlparse(str(llm_cfg.get("base_url") or "")).hostname == "api.deepseek.com"
    return build_llm(llm_cfg, model=resolve_model(llm_cfg, tier="reasoning", agent=agent),
                     effort=llm_cfg.get("reasoning_effort") if takes else None)


_log = logging.getLogger("ken.engine")

_MAX_BACKOFF = 60.0   # cap the sleep between retries on a persistent failure


async def tick_guarded(eng, *, audit: bool = True) -> bool:
    """Run one tick, but never let a single failure kill the daemon. Returns True on
    success, False on a caught failure. A transient error (e.g. 'database is locked'
    when the CLI holds the write lock) is always logged; it is audited only when
    `audit` is set — the caller passes False after the first failure of a streak, so
    a persistent fault does not flood the audit table with a row every second. A
    CancelledError (Ctrl-C / shutdown) propagates untouched."""
    try:
        await eng.tick()
        return True
    except asyncio.CancelledError:
        raise                                       # never swallow a shutdown
    except Exception as exc:  # noqa: BLE001 — one bad tick must not stop the whole daemon
        _log.exception("tick failed; continuing")
        if audit:
            try:
                await db.audit("tick_error", None, repr(exc))
            except Exception:  # noqa: BLE001 — even the audit write can hit the same lock
                _log.exception("could not audit the tick failure")
        return False


def _backoff(fails: int, interval: float) -> float:
    """Sleep before the next tick: the normal interval while healthy, then exponential
    growth over a streak of failures, capped — so a persistent fault stops busy-looping
    at ~1 Hz. A single failure (fails=1) still waits just the normal interval."""
    if fails <= 0:
        return interval
    return min(interval * (2 ** (fails - 1)), _MAX_BACKOFF)


async def run(interval: float = 1.0) -> None:
    """Create the schema if needed, then tick forever. Ctrl-C stops it.

    Exactly one engine may tick a given ~/.ken — two would double-drain the inbox. We
    take the singleton lock first and exit quietly if another engine already holds it
    (e.g. a launchd service, when `ken` is also run by hand). The fd is held for the
    whole process; the OS frees it on exit."""
    lock = db.acquire_engine_lock()
    if lock is None:
        print("ken engine: another engine already owns this ~/.ken — exiting.", flush=True)
        return
    await db.init_db()
    eng = build_engine()
    fails = 0
    while True:
        # audit only the first failure of a streak; back off so a permanent fault does
        # not busy-loop and flood the audit table (~86k rows/day at 1 Hz).
        ok = await tick_guarded(eng, audit=(fails == 0))
        fails = 0 if ok else fails + 1
        await asyncio.sleep(_backoff(fails, interval))
