"""Who calls Ken, and what each caller may do. (ARCHITECTURE.md)

A principal is one caller: the owner, an agent token from config (`http.agent_tokens`), or a
principal made with `ken token add`. A right is one thing it may do. `allowed()` is the one
authority check, and it denies by default: an unknown caller may do nothing.

The channel string stays the caller's identity on every row (`mcp:user` = the owner,
`mcp:agent:<id>` = any other principal), so the cards a caller raised and the answers it may
read keep working across the upgrade. Config tokens are read from config and never stored here;
a token made with `ken token add` is stored as its sha256 only.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
import sqlite3
from contextlib import closing
from dataclasses import dataclass

from . import config, filters
from . import db as _db
from .util import now_ms, slug

RIGHTS = ("read", "propose", "decide", "inbox", "as-owner")
# the kinds a right can name: `read:<kind>` reads one kind, `propose:<kind>` proposes one kind;
# plain `read` / `propose` cover every kind (and any namespace outside this list)
KINDS = ("tasks", "events", "people", "projects", "assets", "preferences", "facts", "decisions")
OWNER_ID = "owner"
AGENT_RIGHTS = frozenset({"read", "propose"})     # an agent token from config: read all, propose (as `world`)
READ_LOG_DAYS = 90
CLAIM_DAYS = 7                                    # an approved agent's token can be claimed this long after the yes
_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")


@dataclass(frozen=True)
class Principal:
    id: str
    rights: frozenset

    @property
    def channel(self) -> str:
        return "mcp:user" if self.id == OWNER_ID else f"mcp:agent:{self.id}"


OWNER = Principal(OWNER_ID, frozenset(RIGHTS))
NOBODY = Principal("nobody", frozenset())         # an outside caller Ken does not know: no right at all


def valid_right(right: str) -> bool:
    verb, _, kind = right.partition(":")
    return right in RIGHTS or (verb in ("read", "propose") and kind in KINDS)


def allowed(p: Principal | None, right: str) -> bool:
    """The one authority check. No principal, or a right it does not hold: no. `read` covers every
    `read:<kind>` and `propose` every `propose:<kind>`; `read:any` / `propose:any` ask for at least
    one kind (the rows are then filtered by kind)."""
    if p is None:
        return False
    if right in p.rights:
        return True
    verb, _, kind = right.partition(":")
    if verb not in ("read", "propose") or not kind:
        return False
    return verb in p.rights or (kind == "any" and any(r.startswith(verb + ":") for r in p.rights))


def readable(p: Principal | None) -> frozenset | None:
    """The kinds a caller may read: None = every kind; else the kinds its `read:<kind>` rights name."""
    if allowed(p, "read"):
        return None
    return frozenset(r.split(":", 1)[1] for r in (p.rights if p else ()) if r.startswith("read:"))


def lacking(p: Principal | None, rights) -> list[str]:
    """The known rights in `rights` that `p` may not give to an agent it proposes: each one it does not hold
    (allowed(); `decide`, `inbox` and `as-owner` only when held as they are). The owner holds every right."""
    return sorted({r for r in rights if valid_right(r) and not allowed(p, r)})


def id_of_channel(channel: str | None) -> str | None:
    """The principal id behind a channel: the owner for `mcp:user` (a token or stdio on the owner's
    machine) and `cli:local`; the id for `mcp:agent:<id>`; None for anything else."""
    c = str(channel or "")
    if c in ("mcp:user", "cli:local"):
        return OWNER_ID
    if c.startswith("mcp:agent:") and c[len("mcp:agent:"):]:
        return c[len("mcp:agent:"):]
    return None


def config_agents() -> set[str]:
    """The principal ids of the agent tokens in config (`http.agent_tokens`)."""
    return {slug(str(name)) for name, tok in (config.section("http").get("agent_tokens") or {}).items() if tok}


async def resolve(pid: str | None) -> Principal | None:
    """The principal and its rights, or None (no rights). A principal made with `ken token add`
    wins over a config agent of the same id; a revoked one has no rights."""
    if not pid:
        return None
    if pid == OWNER_ID:
        return OWNER
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT rights, revoked_at FROM principals WHERE id=?", (pid,))).fetchone()
    if row is not None:
        return None if row["revoked_at"] else Principal(pid, frozenset(json.loads(row["rights"])))
    return Principal(pid, AGENT_RIGHTS) if pid in config_agents() else None


async def of_action(action) -> Principal | None:
    """The principal an Action came from: its `principal`, else (a row from before the column) its channel."""
    return await resolve(getattr(action, "principal", "") or id_of_channel(getattr(action, "channel", "")))


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ponytail: in memory, per process: a token's last_used_at is written at most once a minute, so a busy
# agent does not write on every call (a restart writes again at once). Ken Cloud runs one process per engine.
_TOUCHED: dict[str, int] = {}             # token hash -> when its last_used_at was last written (ms)


class Paused(PermissionError):
    """A live token of a principal the owner paused: the HTTP gate refuses the call with this text."""


async def by_token(token: str) -> Principal | None:
    """The principal a stored token belongs to, or None (unknown or revoked). A paused principal raises
    Paused. It stamps nothing: the HTTP gate calls touch() once the call has succeeded."""
    return await by_hash(_hash(token)) if token else None


async def by_hash(h: str) -> Principal | None:
    """by_token for a token known by its sha256 only: an OAuth grant keeps the hash of its agent's token row
    (oauth.py), so that row's revoke and pause are the grant's too."""
    async with _db.get_db() as c:
        row = await (await c.execute(
            "SELECT t.principal, p.paused_at FROM tokens t JOIN principals p ON p.id = t.principal "
            "WHERE t.hash=? AND t.revoked_at IS NULL AND p.revoked_at IS NULL", (h,))).fetchone()
    if row and row["paused_at"]:
        raise Paused(f"forbidden: this agent ({row['principal']}) is paused by the owner. Its token, rights and "
                     "data stay; it works again when the owner resumes it.")
    return await resolve(row["principal"]) if row else None


async def touch(token: str) -> None:
    """Stamp a stored token's last_used_at (at most once a minute): a call it authenticated has succeeded.
    A refused call (403, 429) stamps nothing, so "Connected" means a call that worked."""
    await touch_hash(_hash(token))


async def touch_hash(h: str) -> None:
    """touch() for a token known by its sha256 only (an OAuth grant's token row)."""
    now = now_ms()
    if 0 <= now - _TOUCHED.get(h, now - 60_000) < 60_000:
        return
    _TOUCHED[h] = now
    try:
        async with _db.get_db() as c:
            await c.execute("UPDATE tokens SET last_used_at=? WHERE hash=? AND revoked_at IS NULL", (now, h))
            await c.commit()
    except Exception:  # bookkeeping (a locked database) must never fail a good token: logged
        logging.getLogger("ken.principals").warning("last_used_at not written for %s", h[:8], exc_info=True)


async def any_token() -> bool:
    """True when a stored token is live: then the HTTP gate is on even with no config token."""
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT 1 FROM tokens WHERE revoked_at IS NULL LIMIT 1")).fetchone()
    return row is not None


def any_token_sync() -> bool:
    """`any_token` for code that is not async (the HTTP app, before it serves)."""
    try:
        with closing(sqlite3.connect(_db.db_path())) as c:
            return c.execute("SELECT 1 FROM tokens WHERE revoked_at IS NULL LIMIT 1").fetchone() is not None
    except sqlite3.Error:
        return False                      # no tokens table yet: no stored token


class NameInUse(ValueError):
    """POST /tokens with "new": the name already has a live principal."""


async def _audit(kind: str, name: str, **reason) -> None:
    """One audit row per change to who may call Ken: the owner made it (`ken token`, the web UI)."""
    tok = _db.WHO.set(OWNER_ID)
    try:
        await _db.audit(kind, name, json.dumps(reason, sort_keys=True))
    finally:
        _db.WHO.reset(tok)


def _check_rights(rights) -> None:
    bad = [r for r in rights or [] if not valid_right(r)]
    if bad:
        raise ValueError(f"unknown right(s) {', '.join(bad)}; rights are {', '.join(RIGHTS)}, "
                         f"or read:<kind> / propose:<kind> for a kind in {', '.join(KINDS)}")


async def _make(c, name: str, rights: list[str], platform: str, now: int, *, proposed_by: str | None = None,
                card: str | None = None) -> None:
    """Make `name` live as a new principal, on `c` (the caller commits). A revoked name starts a new life: these
    rights and platform, a new `created_at`, and nothing of its earlier life (no proposal, no claim, no token)."""
    await c.execute("INSERT INTO principals (id, rights, created_at, platform, proposed_by, card) VALUES (?,?,?,?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET rights=excluded.rights, created_at=excluded.created_at, "
                    "platform=excluded.platform, proposed_by=excluded.proposed_by, card=excluded.card, "
                    "revoked_at=NULL, paused_at=NULL, claimed_at=NULL",
                    (name, json.dumps(sorted(set(rights))), now, platform or None, proposed_by, card))
    # a token of the name's earlier life never works again (revoke() stamped each one; this makes sure)
    await c.execute("UPDATE tokens SET revoked_at=? WHERE principal=? AND revoked_at IS NULL", (now, name))


async def add(name: str, rights: list[str] | None, platform: str = "", *, new: bool = False) -> tuple[str, str]:
    """A new token for principal `name` (created with `rights` and `platform` when new; a live
    principal keeps them unless `rights` is given). With `new`, a live name is refused (NameInUse).
    A revoked name becomes live again, as a new one: `rights` and `platform` from this call, a new
    `created_at`, and this one token. Its old tokens stay revoked.
    Returns (the token, shown once; its short id)."""
    if not _NAME.match(name or ""):
        raise ValueError("a name is 1-40 characters: a-z, 0-9 and '-', starting with a letter or digit")
    if name == OWNER_ID or name in config_agents():
        raise ValueError(f"'{name}' is taken (the owner, or an agent token in config)")
    _check_rights(rights)
    token = secrets.token_urlsafe(32)
    now = now_ms()
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT revoked_at, rights FROM principals WHERE id=?", (name,))).fetchone()
        revived = row is not None and bool(row["revoked_at"])
        if row is not None and new and not revived:
            raise NameInUse(f"'{name}' is in use; choose another name")
        was = None if row is None else json.loads(row["rights"])
        if row is None or revived:
            if not rights:
                raise ValueError("a new principal needs --rights" if row is None
                                 else f"'{name}' is revoked; give --rights to make it live again")
            await _make(c, name, rights, platform, now)
        elif rights:
            await c.execute("UPDATE principals SET rights=? WHERE id=?", (json.dumps(sorted(set(rights))), name))
        await c.execute("INSERT INTO tokens (hash, principal, created_at) VALUES (?,?,?)", (_hash(token), name, now))
        await c.commit()
    await _audit("token_added", name, token=_hash(token)[:8], platform=platform or None,
                 to=sorted(set(rights)) if rights else was, **({"from": was} if was is not None else {}),
                 **({"revived": True} if revived else {}))
    return token, _hash(token)[:8]


async def taken(name: str) -> bool:
    """True when `name` is live now: the owner, an agent token in config, or a principal that is not revoked."""
    if name == OWNER_ID or name in config_agents():
        return True
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT 1 FROM principals WHERE id=? AND revoked_at IS NULL", (name,))).fetchone()
    return row is not None


async def is_paused(pid: str) -> bool:
    """True when the owner paused the principal `pid`."""
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT paused_at FROM principals WHERE id=?", (pid,))).fetchone()
    return bool(row and row["paused_at"])


async def approve(name: str, rights: list[str], platform: str, *, proposed_by: str, card: str, conn) -> None:
    """The agent the owner said yes to on card `card`: live with `rights` and `platform`, and NO token (claim()
    mints it for `proposed_by`). Written on `conn`, in the gate's transaction: the gate commits. A name that is
    live now raises NameInUse before anything is written."""
    if not _NAME.match(name or "") or name == OWNER_ID or name in config_agents():
        raise NameInUse(f"the name '{name}' is taken")
    _check_rights(rights)
    if not conn.in_transaction:
        await conn.execute("BEGIN IMMEDIATE")            # the name check and the insert see the same table
    row = await (await conn.execute("SELECT revoked_at FROM principals WHERE id=?", (name,))).fetchone()
    if row is not None and not row["revoked_at"]:
        raise NameInUse(f"the name '{name}' is in use now")
    await _make(conn, name, rights, platform, now_ms(), proposed_by=proposed_by, card=card)


async def claim(card: str, by: str) -> tuple[str, str] | None:
    """(the agent's name, its new token) for the agent approved on card `card`, when `by` proposed it, nobody
    claimed it yet, it is not revoked and the yes is at most CLAIM_DAYS old. The token is minted now: Ken keeps
    its sha256 only. The claim and the token are one transaction: a failure leaves neither, so the claim stays
    open. Never for the owner: every owner client (an OAuth app too) is the one principal `owner`, so the owner
    makes the token in the Ken app. None in every other case, with no reason: a refusal tells nothing."""
    if by == OWNER_ID:
        return None
    now, token = now_ms(), secrets.token_urlsafe(32)
    async with _db.get_db() as c:
        await c.execute("BEGIN IMMEDIATE")               # two claims at once: the second sees the first one's claim
        row = await (await c.execute(
            "SELECT id FROM principals WHERE card=? AND proposed_by=? AND claimed_at IS NULL AND revoked_at IS NULL "
            "AND created_at >= ?", (card, by, now - CLAIM_DAYS * 86_400_000))).fetchone()
        if row is None or row["id"] in config_agents():  # the name went to config meanwhile: no token, no claim
            return None                                  # (the connection closes: the transaction rolls back)
        await c.execute("UPDATE principals SET claimed_at=? WHERE id=?", (now, row["id"]))
        await c.execute("INSERT INTO tokens (hash, principal, created_at) VALUES (?,?,?)", (_hash(token), row["id"], now))
        await c.commit()
    await _audit("agent_claimed", row["id"], card=card, by=by, token=_hash(token)[:8])
    return row["id"], token


async def set_rights(name: str, rights: list[str]) -> bool:
    """Change the rights of the live principal `name`, as `ken token add NAME --rights` does, with no new
    token. False when there is no such principal, or it is revoked."""
    if not rights:
        raise ValueError("send at least one right; to take every right away, revoke the name")
    _check_rights(rights)
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT rights FROM principals WHERE id=? AND revoked_at IS NULL", (name,))).fetchone()
        cur = await c.execute("UPDATE principals SET rights=? WHERE id=? AND revoked_at IS NULL",
                              (json.dumps(sorted(set(rights))), name))
        await c.commit()
    if cur.rowcount > 0:
        await _audit("rights", name, **{"from": json.loads(row["rights"]), "to": sorted(set(rights))})
    return cur.rowcount > 0


async def set_paused(name: str, paused: bool) -> bool:
    """Pause or resume the live principal `name`. Paused, each of its tokens is refused (Paused); its rights,
    tokens and data stay, and Resume undoes it. False when there is no such principal, or it is revoked."""
    async with _db.get_db() as c:
        row = await (await c.execute("SELECT paused_at FROM principals WHERE id=? AND revoked_at IS NULL", (name,))).fetchone()
        if row is None:
            return False
        if bool(row["paused_at"]) == paused:
            return True                       # already so: no change, no audit row
        await c.execute("UPDATE principals SET paused_at=? WHERE id=?", (now_ms() if paused else None, name))
        await c.commit()
    await _audit("paused" if paused else "resumed", name)
    return True


async def listing() -> list[dict]:
    """Every principal made with `ken token add` or an agent card, with its rights, platform, when it was made (for an
    agent from a card: the yes), revoked and paused (ms epoch), who proposed it (an agent card; else None) and its tokens (short ids only), each with last_used_at (ms epoch, None = never): when it last authenticated."""
    async with _db.get_db() as c:
        ps = await (await c.execute("SELECT * FROM principals ORDER BY created_at")).fetchall()
        ts = await (await c.execute("SELECT hash, principal, created_at, revoked_at, last_used_at FROM tokens "
                                    "ORDER BY created_at")).fetchall()
    return [{"id": p["id"], "rights": json.loads(p["rights"]), "revoked": bool(p["revoked_at"]),
             "platform": p["platform"], "created_at": p["created_at"],
             "revoked_at": p["revoked_at"], "paused": bool(p["paused_at"]), "paused_at": p["paused_at"],
             "proposed_by": p["proposed_by"],
             "tokens": [{"id": t["hash"][:8], "revoked": bool(t["revoked_at"]), "last_used_at": t["last_used_at"]}
                        for t in ts if t["principal"] == p["id"]]}
            for p in ps]


async def revoke(name: str, token_id: str = "") -> bool:
    """Revoke one token (by its short id) or, with no token id, the principal and all its tokens."""
    now = now_ms()
    async with _db.get_db() as c:
        if token_id:
            cur = await c.execute("UPDATE tokens SET revoked_at=? WHERE principal=? AND substr(hash, 1, 8)=? "
                                  "AND revoked_at IS NULL", (now, name, token_id))
        else:
            cur = await c.execute("UPDATE principals SET revoked_at=? WHERE id=? AND revoked_at IS NULL", (now, name))
            await c.execute("UPDATE tokens SET revoked_at=? WHERE principal=? AND revoked_at IS NULL", (now, name))
        await c.commit()
    if cur.rowcount > 0:
        await _audit("token_revoked", name, token=token_id or None)
    return cur.rowcount > 0


async def log_read(pid: str, what: str, args: dict | None = None) -> None:
    """One row per read by a caller other than the owner: who, which tool or route, its arguments,
    when. Rows older than READ_LOG_DAYS go. Arguments that hold a secret are kept as its kind only."""
    now = now_ms()
    text = json.dumps(args or {}, sort_keys=True, default=str)
    if kind := filters.secret(text):
        text = json.dumps({"secret": kind})
    async with _db.get_db() as c:
        await c.execute("INSERT INTO read_log (principal, what, args, at) VALUES (?,?,?,?)",
                        (pid, what, text[:500], now))
        await c.execute("DELETE FROM read_log WHERE at < ?", (now - READ_LOG_DAYS * 86_400_000,))
        await c.commit()
