"""The web UI's files. The React app in `ui/` builds into `ken/web/` (Vite), and the wheel ships
that folder; the HTTP front door (`mcp_server.http_app`) serves it. The files hold no data: each
screen reads through /mcp as the owner. A checkout with no build answers a page that says how to
build it, so the engine needs no Node to run."""
from __future__ import annotations

import html
import re
import sys
from pathlib import Path

from starlette.responses import FileResponse, HTMLResponse, PlainTextResponse, Response

DIST = Path(__file__).parent / "web"
BUILD = "npm --prefix ui ci && npm --prefix ui run build"
HASHED = "public, max-age=31536000, immutable"    # Vite puts a hash of the content in each asset's name
FRESH = "no-cache"                                # index.html: always revalidate, so a new build shows at once
SAFE = {"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY"}
# the types the build makes, fixed here: a system's mime table may not know .woff2
TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2",
         ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json"}
NOT_BUILT = f"""<!doctype html><meta charset="utf-8"><title>Ken</title>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:64px auto;padding:0 24px;line-height:1.5">
<h1 style="font-size:20px">The web UI is not built</h1>
<p>This engine runs from a checkout with no built UI. The MCP server and the HTTP routes work as usual.
To build the UI (Node 22.22 or newer), run this in the repository root, then reload:</p>
<pre style="background:#EEEEEA;padding:12px;border-radius:8px;white-space:pre-wrap"><code>{BUILD}</code></pre>
<p>A release package already holds the built UI.</p></body>"""
# The `ui` config keys a host sets (Ken Cloud's gateway), and the <meta> tag that gives each to the page
HOSTED = {"mcp_url": "ken-mcp-url", "account_url": "ken-account-url", "bar_url": "ken-bar-url"}
_URL = re.compile(r"https?://[^/?#\s]+\S*")


def hosted(cfg: dict) -> str:
    """The <meta> tags for the `ui` config section: one for each key that is an absolute http(s) URL,
    HTML-escaped. An unset or empty key gives no tag. Any other value gives no tag and a warning at start
    (without the value: it can hold a secret)."""
    tags = ""
    for key, name in HOSTED.items():
        value = cfg.get(key)
        if value is None or value == "":
            continue
        if not (isinstance(value, str) and value.isprintable() and _URL.fullmatch(value)):
            print(f"ken mcp: warning: ui.{key} is not an absolute http(s) URL, so the web UI ignores it",
                  file=sys.stderr, flush=True)
            continue
        tags += f'<meta name="{name}" content="{html.escape(value)}">'
    return tags


def serve(path: str, head: str = "") -> Response:
    """The response to GET /<path>, a path under no engine route: a built file, else index.html for
    an app route (the app routes itself), with `head` (the tags from `hosted`) before </head>. A missing
    file is 404, never the app."""
    if "\x00" in path:
        return PlainTextResponse("not found", 404)
    index = DIST / "index.html"
    if not index.is_file():
        return HTMLResponse(NOT_BUILT, 503, headers=SAFE)
    if path and path != "index.html":                     # the index always gets `head`
        file = (DIST / path).resolve()
        if file.is_relative_to(DIST.resolve()) and file.is_file():
            cache = HASHED if path.startswith("assets/") else FRESH
            return FileResponse(file, media_type=TYPES.get(file.suffix), headers={"Cache-Control": cache, **SAFE})
        if "." in path.rsplit("/", 1)[-1]:
            return PlainTextResponse("not found", 404)    # a missing file, not an app route
    if head:
        page = index.read_text().replace("</head>", f"{head}</head>", 1)
        return HTMLResponse(page, headers={"Cache-Control": FRESH, **SAFE})
    return FileResponse(index, media_type="text/html", headers={"Cache-Control": FRESH, **SAFE})
