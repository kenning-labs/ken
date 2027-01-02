"""OAuth 2.1 sign-in for /mcp: an app connects with one address and no token to paste, as ONE agent.

The engine's HTTP app is the authorization server AND the resource server. Every address comes from one issuer,
`http.url` in config (default http://127.0.0.1:<http.port>):

  GET  /.well-known/oauth-protected-resource[/mcp]   who signs apps in for /mcp (RFC 9728); ?agent= is echoed
  GET  /.well-known/oauth-authorization-server       the endpoints below (RFC 8414)
  POST /register                                     an app registers itself (RFC 7591): allowed redirects only
  GET  /authorize                                    -> /connect?request=<id>, the consent page
  GET  /connect?request=<id>                         the consent page: "Connect as" (the owner only: owner_here)
  POST /connect                                      its answer (a form, with a one-time nonce) -> back to the app
  POST /token                                        code -> access token (1 h) + refresh token (rotates)
  POST /revoke                                       the app signs out: that grant ends (RFC 7009)

The standard endpoints (PKCE, the client check, the error shapes) are the MCP library's own handlers
(mcp.server.auth); this file is the storage behind them and the consent step. Ported from Ken Cloud's gateway,
with no sign-in of its own: the engine has one owner, and owner_here() decides who that is.

A grant names one principal. "A new agent" (the default, with Read and propose) or an agent that exists gets one
more row in `tokens` (principals.add) whose token nobody ever sees: the grant keeps the hash of that row, so the
agent's rights, cards, Pause and Revoke (`ken token revoke <name>`) apply to the app at once, and its Agents page
shows the sign-in as one token. "You" acts as the owner while `http.token` stays the same. A grant's token works on
/mcp, and a grant as You on Ask too (/turns, /threads: the terminal app's chat on another machine; mcp_server.http_app).
Never on the other owner's routes (/tokens), and never as the Ken app itself. An app may name the
agent in its address (/mcp?agent=writer): Claude Code keeps one sign-in per address, so each folder gets its own.
"""
from __future__ import annotations

import hashlib
import hmac
import html
import json
import re
import secrets
import time
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from mcp.server.auth.provider import (
    AccessToken,
    AuthorizationCode,
    AuthorizationParams,
    AuthorizeError,
    RefreshToken,
    RegistrationError,
    TokenError,
)
from mcp.server.auth.routes import (
    build_metadata,
    build_resource_metadata_url,
    cors_middleware,
    create_auth_routes,
)
from mcp.server.auth.settings import ClientRegistrationOptions, RevocationOptions
from mcp.shared.auth import OAuthClientInformationFull, OAuthToken, ProtectedResourceMetadata
from pydantic import AnyHttpUrl
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from starlette.routing import Route

from . import db, principals

SCOPE = "ken"
RIGHTS = {"read-propose": ["read", "propose"], "propose": ["propose"], "read": ["read"]}   # a new agent's choice
RIGHTS_LABEL = {"read-propose": "Read and propose", "propose": "Propose only", "read": "Read only"}
ACCESS_TTL, REFRESH_TTL, CODE_TTL, PENDING_TTL = 3600, 60 * 86400, 300, 600
MAX_STATE, MAX_PENDING = 512, 100
# Who may connect. An app gets the code at its redirect address, so that address is what we trust, not the name an
# app gives itself. ponytail: a fixed list, as on Ken Cloud; cloud apps reach this engine only once it is public.
# host -> (the name the consent page shows, the callback paths; one that ends in "/" is a prefix)
APPS = {"claude.ai": ("Claude", ("/api/mcp/auth_callback",)),
        "claude.com": ("Claude", ("/api/mcp/auth_callback",)),
        "chatgpt.com": ("ChatGPT", ("/connector_platform_oauth_redirect", "/connector/oauth/"))}
LOOPBACK = {"localhost", "127.0.0.1", "::1"}       # an app on this computer (Claude Code), any port
# the sign-in's own paths: open to anyone at the HTTP gate (the consent page checks the owner itself: owner_here)
PATHS = frozenset({"/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp",
                   "/.well-known/oauth-authorization-server", "/register", "/authorize", "/token", "/revoke", "/connect"})


def redirect_ok(uri) -> bool:
    """An app's own callback address: the exact path on a known host, or any path on this computer. Another page on
    a trusted host could leak the code (an open redirect, a page that logs its query), so a host alone is not enough."""
    try:
        p = urlparse(str(uri))
        if p.fragment or p.username or p.password:
            return False
        if p.scheme == "http" and p.hostname in LOOPBACK:
            return True
        paths = APPS[p.hostname][1] if p.scheme == "https" and p.hostname in APPS and p.port in (None, 443) else ()
    except ValueError:
        return False
    return any((p.path.startswith(x) and len(p.path) > len(x)) if x.endswith("/") else p.path == x for x in paths)


def _loopback(uri) -> bool:
    p = urlparse(str(uri))
    return p.scheme == "http" and p.hostname in LOOPBACK


def app_name(redirect_uri, client_name: str | None) -> str:
    """What the consent page calls the app: OUR name for a known host (an app's own name is free text)."""
    host = urlparse(str(redirect_uri)).hostname
    return APPS[host][0] if host in APPS else (client_name or "An app")[:60]


def name_of(app: str) -> str:
    """A new agent's name from the app's name: "Claude Code (ken)" -> "claude-code". '' when nothing is left."""
    base = re.sub(r"\s*\([^)]*\)\s*$", "", app)
    return re.sub(r"[^a-z0-9]+", "-", base.lower()).strip("-")[:40].rstrip("-")


class Client(OAuthClientInformationFull):
    def validate_redirect_uri(self, redirect_uri):
        """A loopback address matches with the port ignored (RFC 8252 7.3): the app picks a free port each time."""
        if redirect_uri is not None and _loopback(redirect_uri):
            want = urlparse(str(redirect_uri))
            for r in self.redirect_uris or []:
                have = urlparse(str(r))
                if _loopback(r) and (have.hostname, have.path) == (want.hostname, want.path):
                    return redirect_uri
        return super().validate_redirect_uri(redirect_uri)


def owner_here(request: Request, owner: bool, port: int) -> bool:
    """Who may answer a sign-in: the owner. The engine has no user accounts, so the owner is a request that carries
    the owner's principal (`owner`: a Bearer http.token; the ken-net proxy adds it for the owner's own devices), or
    one from this computer (a loopback peer) to a loopback Host with the engine's port (a page that points its own
    DNS name at 127.0.0.1 sends that name as the Host, and is refused).
    ponytail: on a Mac with more than one OS user, loopback is not proof of the owner: each user's browser reaches
    127.0.0.1. (The owner's own processes can read ~/.ken/config.yaml anyway.) Check the peer's uid, or ask for
    http.token once, when the Mac has other users."""
    if owner:
        return True
    peer = request.client.host if request.client else ""
    host = request.headers.get("host", "").lower()
    return peer in ("127.0.0.1", "::1") and host in (f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}")


def _h(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


def _with(uri: str, **params) -> str:
    """The redirect address with these query values added (its own query stays)."""
    p = urlparse(uri)
    q = parse_qsl(p.query, keep_blank_values=True) + [(k, v) for k, v in params.items() if v is not None]
    return urlunparse(p._replace(query=urlencode(q)))


class Provider:
    """The storage behind the MCP library's OAuth handlers. ponytail: the sign-ins that wait for the owner and the
    codes live in memory, per process (10 and 5 minutes): a restart asks the app to sign in again. The apps and the
    grants are in ken.db."""

    def __init__(self, issuer: str, owner_token: str | None):
        self.issuer = issuer.rstrip("/")
        self.resource = self.issuer + "/mcp"
        self.iss = str(AnyHttpUrl(self.issuer))   # as the metadata prints it (pydantic adds the slash): `iss` must equal it
        self.owner_token = owner_token
        self.owner = _h(owner_token or "")        # an owner grant lives while http.token stays the same
        self.pending: dict[str, dict] = {}        # request id -> {client_id, app, params, nonce, expires_at}
        self.codes: dict[str, dict] = {}          # sha256 of a code -> {client_id, principal, token, params, expires_at}

    def agent_of(self, resource) -> str | None:
        """The agent an address names: '' for /mcp itself, the name for /mcp?agent=<name>, None for any other."""
        r = str(resource or self.resource).rstrip("/")
        if r == self.resource:
            return ""
        base, _, q = r.partition("?")
        name = dict(parse_qsl(q)).get("agent", "") if base.rstrip("/") == self.resource else ""
        return name if principals._NAME.fullmatch(name) and q == "agent=" + name else None

    # ── apps ──
    async def get_client(self, client_id: str) -> Client | None:
        async with db.get_db() as c:
            row = await (await c.execute("SELECT info FROM oauth_clients WHERE client_id=?", (client_id,))).fetchone()
        return Client.model_validate_json(row["info"]) if row else None

    async def register_client(self, client_info: OAuthClientInformationFull) -> None:
        if not all(redirect_ok(u) for u in client_info.redirect_uris or []):
            raise RegistrationError("invalid_redirect_uri", "Ken accepts apps on this computer, Claude and ChatGPT")
        now = int(time.time())
        async with db.get_db() as c:
            # anyone who reaches the port may register: a client the owner never allowed goes after a day
            await c.execute("DELETE FROM oauth_clients WHERE used = 0 AND created_at < ?", (now - 86400,))
            await c.execute("INSERT INTO oauth_clients (client_id, info, created_at) VALUES (?,?,?)",
                            (client_info.client_id, client_info.model_dump_json(exclude_none=True), now))
            await c.commit()

    # ── the owner's Allow ──
    async def authorize(self, client: OAuthClientInformationFull, params: AuthorizationParams) -> str:
        if not (self.owner_token or await principals.any_token()):
            # with no token the gate is off and every caller is the owner: a grant would mean nothing, and its
            # first agent token would turn the gate on under the owner's other apps
            raise AuthorizeError("invalid_request", "this engine has no token: set http.token in ~/.ken/config.yaml")
        if self.agent_of(params.resource) is None:
            raise AuthorizeError("invalid_target", f"this server signs apps in for {self.resource} only")
        if not redirect_ok(params.redirect_uri):
            raise AuthorizeError("invalid_request", "this redirect address is not allowed")
        if len(params.state or "") > MAX_STATE:
            raise AuthorizeError("invalid_request", "state is too long")
        now = time.time()
        for rid in [r for r, p in self.pending.items() if p["expires_at"] < now]:
            del self.pending[rid]
        if len(self.pending) >= MAX_PENDING:
            raise AuthorizeError("temporarily_unavailable", "too many sign-ins are waiting, try again in a few minutes")
        rid = secrets.token_urlsafe(24)
        self.pending[rid] = {"client_id": client.client_id, "app": app_name(params.redirect_uri, client.client_name),
                             "params": params, "nonce": secrets.token_urlsafe(24), "expires_at": now + PENDING_TTL}
        return f"{self.issuer}/connect?{urlencode({'request': rid})}"

    def waiting(self, rid: str) -> dict | None:
        p = self.pending.get(rid)
        return p if p is not None and p["expires_at"] >= time.time() else None

    async def allow(self, pend: dict, principal: str, token: str) -> str:
        """The code for a request the owner allowed, on the app's own address."""
        now = time.time()
        for h in [h for h, c in self.codes.items() if c["expires_at"] < now]:
            del self.codes[h]
        code = secrets.token_urlsafe(32)
        self.codes[_h(code)] = {"client_id": pend["client_id"], "principal": principal, "token": token,
                                "params": pend["params"], "expires_at": now + CODE_TTL}
        async with db.get_db() as c:
            await c.execute("UPDATE oauth_clients SET used = 1 WHERE client_id=?", (pend["client_id"],))
            await c.commit()
        p = pend["params"]
        return _with(str(p.redirect_uri), code=code, state=p.state, iss=self.iss)

    def denied(self, pend: dict) -> str:
        p = pend["params"]
        return _with(str(p.redirect_uri), error="access_denied", state=p.state, iss=self.iss)

    # ── codes and tokens ──
    async def load_authorization_code(self, client: OAuthClientInformationFull, authorization_code: str):
        c = self.codes.get(_h(authorization_code))
        if c is None or c["client_id"] != client.client_id:
            return None
        p = c["params"]
        return AuthorizationCode(code=authorization_code, scopes=p.scopes or [SCOPE], expires_at=c["expires_at"],
                                 client_id=c["client_id"], code_challenge=p.code_challenge, redirect_uri=p.redirect_uri,
                                 redirect_uri_provided_explicitly=p.redirect_uri_provided_explicitly,
                                 resource=self.resource, subject=c["principal"])

    async def exchange_authorization_code(self, client: OAuthClientInformationFull, authorization_code: AuthorizationCode):
        c = self.codes.pop(_h(authorization_code.code), None)      # a code works once
        if c is None:
            raise TokenError("invalid_grant", "this code was used already")
        return await self._issue(client.client_id, c["principal"], c["token"], authorization_code.scopes)

    async def _issue(self, client_id: str, principal: str, token: str, scopes: list[str]) -> OAuthToken:
        access, refresh, now = "kat_" + secrets.token_urlsafe(32), "krt_" + secrets.token_urlsafe(32), int(time.time())
        async with db.get_db() as c:
            await c.execute("DELETE FROM oauth_tokens WHERE expires_at < ? OR token IN "
                            "(SELECT hash FROM tokens WHERE revoked_at IS NOT NULL)", (now,))
            await c.executemany("INSERT INTO oauth_tokens (hash, kind, client_id, principal, token, scopes, expires_at) "
                                "VALUES (?,?,?,?,?,?,?)",
                                [(_h(access), "access", client_id, principal, token, " ".join(scopes), now + ACCESS_TTL),
                                 (_h(refresh), "refresh", client_id, principal, token, " ".join(scopes), now + REFRESH_TTL)])
            await c.commit()
        return OAuthToken(access_token=access, expires_in=ACCESS_TTL, scope=" ".join(scopes), refresh_token=refresh)

    async def _row(self, token: str, kind: str):
        async with db.get_db() as c:
            return await (await c.execute("SELECT * FROM oauth_tokens WHERE hash=? AND kind=? AND expires_at >= ?",
                                          (_h(token), kind, int(time.time())))).fetchone()

    async def _live(self, row) -> principals.Principal | None:
        """The principal a grant acts as now, or None: the owner while http.token is the one it was given under; an
        agent while its token row is live (revoked: None; paused: principals.Paused)."""
        if row["principal"] == principals.OWNER_ID:
            return principals.OWNER if hmac.compare_digest(row["token"], self.owner) else None
        p = await principals.by_hash(row["token"])
        return p if p is not None and p.id == row["principal"] else None

    async def grant(self, token: str) -> tuple[principals.Principal, str] | None:
        """For the HTTP gate: (the principal, the hash of its token row to stamp; '' for the owner) of a live access
        token, else None. A paused agent raises principals.Paused, as its own token does."""
        row = await self._row(token, "access")
        p = await self._live(row) if row is not None else None
        return (p, "" if p.id == principals.OWNER_ID else row["token"]) if p is not None else None

    async def load_refresh_token(self, client: OAuthClientInformationFull, refresh_token: str):
        row = await self._row(refresh_token, "refresh")
        if row is None or row["client_id"] != client.client_id:
            return None
        try:
            if await self._live(row) is None:        # revoked (or http.token changed): the app signs in again
                return None
        except principals.Paused:                    # paused: the grant stays, and works again on Resume
            pass
        return RefreshToken(token=refresh_token, client_id=row["client_id"], scopes=row["scopes"].split(),
                            expires_at=row["expires_at"], resource=self.resource, subject=row["principal"])

    async def exchange_refresh_token(self, client: OAuthClientInformationFull, refresh_token: RefreshToken,
                                     scopes: list[str]) -> OAuthToken:
        # ponytail: a second use of an old refresh token is refused, but it does not end the whole chain
        # (RFC 9700 4.14.2); add that when tokens leave this computer
        async with db.get_db() as c:                 # rotation: the old refresh token dies with this use
            row = await (await c.execute("SELECT token FROM oauth_tokens WHERE hash=? AND kind='refresh'",
                                         (_h(refresh_token.token),))).fetchone()
            cur = await c.execute("DELETE FROM oauth_tokens WHERE hash=? AND kind='refresh'", (_h(refresh_token.token),))
            await c.commit()
        if row is None or cur.rowcount != 1:
            raise TokenError("invalid_grant", "this refresh token was used already")
        return await self._issue(client.client_id, refresh_token.subject, row["token"], scopes)

    async def load_access_token(self, token: str) -> AccessToken | None:
        row = await self._row(token, "access")
        return None if row is None else AccessToken(token=token, client_id=row["client_id"], scopes=row["scopes"].split(),
                                                    expires_at=row["expires_at"], resource=self.resource,
                                                    subject=row["principal"])

    async def sign_out(self, token: str) -> None:
        """RFC 7009: the grant of this access or refresh token ends. An agent's token row is revoked with it.
        ponytail: owner grants of one client share a key, so one sign-out as You ends each of them."""
        row = await self._row(token, "refresh") or await self._row(token, "access")
        if row is None:
            return
        async with db.get_db() as c:
            await c.execute("DELETE FROM oauth_tokens WHERE client_id=? AND principal=? AND token=?",
                            (row["client_id"], row["principal"], row["token"]))
            await c.commit()
        if row["principal"] != principals.OWNER_ID:
            await principals.revoke(row["principal"], row["token"][:8])


def challenge(provider: Provider, had_token: bool, query: str) -> Response:
    """401 on /mcp: where a client finds the sign-in (RFC 9728 5.1). On an agent's address (/mcp?agent=writer) the
    document it points to names that address as the resource, so the client's /authorize names the agent too."""
    agent = dict(parse_qsl(query)).get("agent", "")
    meta = str(build_resource_metadata_url(AnyHttpUrl(provider.resource)))
    meta += "?agent=" + agent if principals._NAME.fullmatch(agent) else ""
    parts = [f'Bearer resource_metadata="{meta}"', f'scope="{SCOPE}"']
    if had_token:
        parts.insert(1, 'error="invalid_token"')
    return Response("unauthorized: the Bearer token does not match", 401, headers={"WWW-Authenticate": ", ".join(parts)},
                    media_type="text/plain")


# ── the consent page: server-drawn HTML, no script. Ken's web UI tokens (ui/src/tokens.css), in light and dark. ──
HEADERS = {"Cache-Control": "no-store", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
           "Referrer-Policy": "no-referrer",
           "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"}
STYLE = """:root{color-scheme:light dark;--ground:light-dark(#F5F5F2,#101011);--well:light-dark(#FFFFFF,#19191C);
--row:light-dark(#EBEBE6,#1F1F23);--ink:light-dark(#1F1F1C,#ECECEF);--soft:light-dark(#5C5C56,#98989F);
--line:light-dark(#ECECE7,rgb(255 255 255/.05));--hair:light-dark(#E3E3DD,rgb(255 255 255/.085));
--sky:light-dark(#2751B8,#7D9BEB);--pill:light-dark(#E3E8F4,#1B2444);--red:light-dark(#B9472F,#FF5A4D);
--font:"Inter Variable",Inter,system-ui,-apple-system,sans-serif}
*{box-sizing:border-box}html,body{margin:0;background:var(--ground)}
body{color:var(--ink);font:400 15px/1.45 var(--font);-webkit-font-smoothing:antialiased}
main{display:flex;flex-direction:column;align-items:center;width:min(100%,460px);margin:0 auto;padding:48px 20px 40px}
.mark{display:grid;place-items:center;width:52px;height:52px;margin-bottom:20px;border-radius:14px;background:var(--pill);
color:var(--sky);font-weight:600;font-size:22px}
h1{margin:0;font-size:24px;line-height:30px;font-weight:600;letter-spacing:-.02em;text-align:center;text-wrap:balance}
p{margin:10px 0 0;color:var(--soft);text-align:center;text-wrap:pretty}
form,.row{width:100%}
fieldset{margin:22px 0 0;padding:0;border:0}
legend{padding:0 2px 8px;font-size:13px;color:var(--soft)}
label.o{display:flex;align-items:center;gap:10px;min-height:48px;padding:8px 2px;border-top:1px solid var(--hair);cursor:pointer}
label.o:last-of-type{border-bottom:1px solid var(--hair)}
label.o input{flex:none;width:16px;height:16px;margin:0;accent-color:var(--sky)}
label.o small{margin-left:auto;color:var(--soft);font-size:12px;text-align:right}
label.o[aria-disabled=true]{color:var(--soft);cursor:default}
.nw{display:grid;gap:10px;padding:4px 2px 14px 28px}
fieldset:has(input[value=new]:not(:checked)) .nw{display:none}
.nw label{display:grid;gap:4px;font-size:13px;color:var(--soft)}
.nw input,.nw select,textarea{width:100%;min-height:40px;padding:0 12px;border:0;border-radius:10px;background:var(--row);
color:var(--ink);box-shadow:inset 0 0 0 1px var(--hair);font:400 15px/1 var(--font)}
textarea{min-height:92px;padding:10px 12px;margin-top:10px;font:400 12px/1.4 ui-monospace,monospace;color:var(--soft);resize:none}
.row{display:flex;gap:10px;margin-top:24px}
.row>*{flex:1;display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 22px;border:0;
border-radius:999px;background:var(--row);color:var(--ink);box-shadow:inset 0 0 0 1px var(--hair);font:600 15px/1 var(--font);
text-decoration:none;cursor:pointer}
.row>.go{background:var(--ink);color:var(--ground);box-shadow:none}
.muted{font-size:13px;line-height:19px}.err{color:var(--red);font-size:14px}
:focus-visible{outline:2px solid var(--sky);outline-offset:3px}
@media (max-width:520px){main{padding-top:32px}h1{font-size:22px;line-height:28px}.row{flex-direction:column}}"""


def page(title: str, body: str, status: int = 200) -> HTMLResponse:
    return HTMLResponse(f'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" '
                        f'content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">'
                        f'<title>{html.escape(title)}</title><style>{STYLE}</style>'
                        f'<main><div class="mark" aria-hidden="true">K</div>{body}</main>', status, headers=HEADERS)


def ended() -> HTMLResponse:
    return page("Connect to Ken", "<h1>This request has ended.</h1><p>Go back to your app and connect to Ken again.</p>", 404)


def refused() -> HTMLResponse:
    return page("Connect to Ken", "<h1>Only the owner can allow this.</h1><p>Open this page in a browser on the "
                                  "computer that runs Ken.</p>", 403)


async def choices() -> tuple[list[dict], set[str]]:
    """The live agents the owner may connect as (made with `ken token add`, a card or this page), and the names
    that may not be filled in as a new agent: revoked ones (that would bring one back in one click), config's and
    the owner's."""
    every = await principals.listing()
    return ([p for p in every if not p["revoked"]],
            {p["id"] for p in every if p["revoked"]} | principals.config_agents() | {principals.OWNER_ID})


async def consent(pend: dict, rid: str, provider: Provider, *, picked: dict | None = None, err: str = "",
                  status: int = 200) -> HTMLResponse:
    """The page for one waiting request. The default: a new agent with Read and propose, named by the address
    (?agent=) or else by the app's name; the agent of that name when it is live; You last."""
    app = pend["app"]
    live, closed = await choices()
    hint = provider.agent_of(pend["params"].resource) or name_of(app)
    have = next((a for a in live if a["id"] == hint), None)
    note = ""
    if picked is None:
        if have and not have["paused"]:
            picked = {"as": "agent:" + hint}
        elif have:
            picked, note = {"as": ""}, f"{hint} is paused. Resume it in Ken, or pick who connects."
        elif hint in closed:
            picked, note = {"as": "new", "name": ""}, f"The name {hint} was revoked or is taken: pick a new one."
        else:
            picked = {"as": "new", "name": hint}
    e = html.escape

    def option(value: str, label: str, small: str = "", off: bool = False) -> str:
        on = " checked" if picked.get("as") == value else ""
        dis = ' aria-disabled="true"' if off else ""
        return (f'<label class="o"{dis}><input type="radio" name="as" value="{e(value)}"{on}{" disabled" if off else ""}>'
                f'{e(label)}{f"<small>{e(small)}</small>" if small else ""}</label>')

    rights = picked.get("rights") or "read-propose"
    opts = [option("new", "A new agent"),
            '<div class="nw"><label>Its name: a-z, 0-9 and -<input name="name" maxlength="40" autocapitalize="none" '
            f'spellcheck="false" pattern="[a-z0-9][a-z0-9\\-]{{0,39}}" value="{e(picked.get("name", ""))}"></label>'
            '<label>What it may do<select name="rights">'
            + "".join(f'<option value="{k}"{" selected" if k == rights else ""}>{v}</option>' for k, v in RIGHTS_LABEL.items())
            + "</select></label></div>"]
    opts += [option("agent:" + a["id"], a["id"], "paused" if a["paused"] else ", ".join(a["rights"]), a["paused"])
             for a in live if a["id"] not in principals.config_agents()]
    opts.append(option("owner", "You", "all your rights"))
    host = urlparse(str(pend["params"].redirect_uri)).hostname or ""
    body = (f"<h1>{e(app)} wants to connect to your Ken.</h1>"
            "<p>Pick who it acts as. Each change it makes shows under that name. Most apps need only Read and propose.</p>"
            f'<form method="post" action="/connect"><input type="hidden" name="request" value="{e(rid)}">'
            f'<input type="hidden" name="nonce" value="{e(pend["nonce"])}">'
            f'<fieldset><legend>Connect as</legend>{"".join(opts)}</fieldset>'
            + (f'<p class="muted">{e(note)}</p>' if note else "")
            + (f'<p class="err" role="alert">{e(err)}</p>' if err else "")
            + '<div class="row"><button class="go" name="do" value="allow">Allow</button>'
              '<button name="do" value="cancel" formnovalidate>Cancel</button></div></form>'
            f'<p class="muted">Allow this only if you started it yourself, in {e(app)}. You go back to {e(host)}.</p>')
    return page("Connect to Ken", body, status)


def routes(provider: Provider, is_owner, port: int) -> list[Route]:
    """The OAuth routes. `is_owner()` is true when the HTTP gate resolved the owner's principal for this request."""
    registration = ClientRegistrationOptions(enabled=True, valid_scopes=[SCOPE], default_scopes=[SCOPE])
    revocation = RevocationOptions(enabled=True)
    issuer = AnyHttpUrl(provider.issuer)
    meta = build_metadata(issuer, None, registration, revocation)
    meta.token_endpoint_auth_methods_supported = ["none", "client_secret_post", "client_secret_basic"]
    meta.revocation_endpoint_auth_methods_supported = ["none", "client_secret_post", "client_secret_basic"]
    meta.authorization_response_iss_parameter_supported = True
    meta_json = json.loads(meta.model_dump_json(exclude_none=True))
    prm = json.loads(ProtectedResourceMetadata(resource=AnyHttpUrl(provider.resource), authorization_servers=[issuer],
                                               scopes_supported=[SCOPE], resource_name="Ken").model_dump_json(exclude_none=True))

    async def metadata(_: Request) -> Response:
        return JSONResponse(meta_json, headers={"Cache-Control": "public, max-age=3600"})

    async def resource_doc(request: Request) -> Response:
        """RFC 9728. With ?agent=<name> (the 401 on an agent's address points here): the same document with that
        address as the resource, so the client's /authorize carries the name."""
        name = request.query_params.get("agent", "")
        doc = {**prm, "resource": provider.resource + "?agent=" + name} if principals._NAME.fullmatch(name) else prm
        return JSONResponse(doc, headers={"Cache-Control": "public, max-age=3600"})

    async def connect(request: Request) -> Response:
        if not owner_here(request, is_owner(), port):
            return refused()
        if request.method == "GET":
            rid = request.query_params.get("request", "")
            pend = provider.waiting(rid)
            return await consent(pend, rid, provider) if pend else ended()
        if request.headers.get("sec-fetch-site", "same-origin") not in ("same-origin", "none"):
            return refused()                          # a form on another site (or another port: same-site)
        form = await request.form()
        rid, nonce = str(form.get("request") or ""), str(form.get("nonce") or "")
        pend = provider.waiting(rid)
        if pend is None:
            return ended()
        if not hmac.compare_digest(nonce.encode(), pend["nonce"].encode()):
            return refused()
        if provider.pending.pop(rid, None) is None:   # claimed first: a second Allow finds nothing
            return ended()
        if form.get("do") != "allow":
            return RedirectResponse(provider.denied(pend), 303, headers=HEADERS)
        as_ = str(form.get("as") or "")
        picked = {"as": as_, "name": str(form.get("name") or "").strip(), "rights": str(form.get("rights") or "")}
        try:
            if as_ == "owner":
                principal, link = principals.OWNER_ID, provider.owner
            elif as_.startswith("agent:"):
                principal = as_[6:]
                if not any(a["id"] == principal for a in (await choices())[0]):
                    raise ValueError(f"there is no agent '{principal}' any more: pick another, or make a new one")
                link = principals._hash((await principals.add(principal, None))[0])
            elif as_ == "new" and picked["rights"] in RIGHTS:
                principal = picked["name"]
                if not principals._NAME.fullmatch(principal):
                    raise ValueError("Name the agent: 1 to 40 characters, a-z, 0-9 and -.")
                token, _ = await principals.add(principal, RIGHTS[picked["rights"]], pend["app"][:40], new=True)
                link = principals._hash(token)         # the grant keeps the hash of this row; nobody sees the token
            else:
                raise ValueError("Pick who connects.")
        except ValueError as exc:                     # NameInUse too: the request waits again, with a new nonce
            pend["nonce"] = secrets.token_urlsafe(24)
            provider.pending[rid] = pend
            text = str(exc) + (": pick it in the list, or choose another name" if isinstance(exc, principals.NameInUse) else "")
            return await consent(pend, rid, provider, picked=picked, err=text, status=400)
        to = await provider.allow(pend, principal, link)
        if not _loopback(to):
            return RedirectResponse(to, 303, headers=HEADERS)
        # an app on a computer (Claude Code) waits at its own address there. On another computer than this browser,
        # the owner pastes this address at the app's prompt.
        app, who = html.escape(pend["app"]), "you" if principal == principals.OWNER_ID else html.escape(principal)
        return page("Connect to Ken",
                    f"<h1>One more step.</h1><p>Return to {app} to finish connecting it as {who}.</p>"
                    f'<div class="row"><a class="go" href="{html.escape(to)}">Return to {app}</a></div>'
                    f"<p class=\"muted\">Is {app} on another computer? Copy this address and paste it at its prompt. "
                    "Paste it only into your own terminal, and never send it to anyone: it connects an app to your Ken.</p>"
                    f'<textarea readonly aria-label="The address for {app}">{html.escape(to)}</textarea>')

    async def revoke(request: Request) -> Response:
        """RFC 7009. Our own, not the library's: its request model wants a client_secret field in some versions, so
        a public app got a 400. Whoever holds a token may end it; an unknown token is a 200 too."""
        token = str((await request.form()).get("token") or "")
        if token:
            await provider.sign_out(token)
        return Response(status_code=200, headers={"Cache-Control": "no-store"})

    doc_path = urlparse(str(build_resource_metadata_url(AnyHttpUrl(provider.resource)))).path
    out = [r for r in create_auth_routes(provider, issuer, client_registration_options=registration,
                                         revocation_options=revocation)
           if r.path not in ("/.well-known/oauth-authorization-server", "/revoke")]
    resource_doc = cors_middleware(resource_doc, ["GET", "OPTIONS"])
    return out + [
        Route(doc_path, resource_doc, methods=["GET", "OPTIONS"]),
        Route("/.well-known/oauth-protected-resource", resource_doc, methods=["GET", "OPTIONS"]),   # the root form too
        Route("/.well-known/oauth-authorization-server", cors_middleware(metadata, ["GET", "OPTIONS"]),
              methods=["GET", "OPTIONS"]),
        Route("/revoke", cors_middleware(revoke, ["POST", "OPTIONS"]), methods=["POST", "OPTIONS"]),
        Route("/connect", connect, methods=["GET", "POST"]),
    ]
