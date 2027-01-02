#!/bin/bash
# The integration run: the app's data layer (data.ts) against a LOCAL engine from this checkout, on a temp database,
# with no model but the fake one in Ask (below). The engine (`ken run`) and its MCP server (`ken-mcp --http`) run on a
# free port; it.ts seeds a few commitments and one card, answers the card, marks a commitment done and reads both
# results from the database. Then `ken-tui call` with no KEN_URL and no KEN_TOKEN: it finds the engine in the temp Ken
# home (config.yaml: http). Then, on macOS, the sign-in: OAuth against a fake gateway in front of the same engine, with
# a test Keychain item that it deletes at the end. Then the console by its keys in OpenTUI's test renderer: done, done
# with a note, drop with a reason and undo, each read back from the database. Last, the chat with the owner's token:
# Ask, on the fake model. Nothing here reaches Ken Cloud.
#   PYTHON=<a python with the engine's dev dependencies> tui/it.sh      (default: python3)
set -euo pipefail
TUI=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
TMP=$(mktemp -d)
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null; rm -rf "$TMP"' EXIT
export KEN_HOME=$TMP PYTHONPATH=$(dirname "$TUI")/engine/src
PORT=$($PY -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
# the owner's token, as `ken init` writes it: the app finds the engine with it when no KEN_URL or KEN_TOKEN is set
export OWNER_TOKEN=$($PY -c 'import secrets; print(secrets.token_urlsafe(32))')
# rate_per_minute: this run makes in 2 minutes the calls of an hour of use
printf 'http:\n  host: 127.0.0.1\n  port: %s\n  token: %s\n  rate_per_minute: 1000\n' "$PORT" "$OWNER_TOKEN" > "$TMP/config.yaml"
$PY -m ken init-db > /dev/null
token() { $PY -m ken token add "$1" --rights "$2" | tail -1; }    # shown once: it stays in this shell's environment
# the app signs in as the owner, who may write as the owner (as-owner); hq is an agent whose writes are cards
export KEN_TOKEN=$(token tui read,propose,decide,as-owner) HQ_TOKEN=$(token hq read,propose)
$PY -m ken run > "$TMP/engine.log" 2>&1 & PIDS+=($!); disown
# ken-mcp --http, with the fake model of the engine's Ask tests (engine/tests/test_ask.py FakeLLM) in Ask and no model
# anywhere else: it calls the tools of its script through the engine, then gives its reply. The words of the
# question pick the script. "wait" holds the turn until a stop
$PY - --http > "$TMP/mcp.log" 2>&1 <<'PY' & PIDS+=($!); disown
import asyncio, os, sys
sys.path.insert(0, os.path.dirname(os.environ["PYTHONPATH"]))          # engine/, for tests/
from tests.test_ask import FakeLLM
from ken import ask, mcp_server

class Scripted(FakeLLM):
    async def complete(self, system, messages, **kw):
        text = messages[-1]["content"]
        if "projects" in text:
            self.calls, self.reply = [("tasks", {})], ("You have two open projects.\n\n- Build head of content, in Ken, with no "
                                                       "date\n- Water the plants: a slot today, thirty minutes, with nothing around it")
        elif "wait" in text:
            self.hold = asyncio.Event()
        elif "scout" in text:
            self.calls = [("propose_agent", {"name": "scout", "rights": ["read"], "why": "It reads the ledger for the owner."})]
            self.reply = "Ken asks you to confirm the scout agent."
        else:
            self.reply = "Monday works: nothing else is planned then."
        return await super().complete(system, messages, **kw)

ask._llm = Scripted
ask._decisions = lambda: None
mcp_server.main()
PY
for _ in $(seq 100); do (echo > "/dev/tcp/127.0.0.1/$PORT") 2> /dev/null && break; sleep 0.2; done
export KEN_URL=http://127.0.0.1:$PORT/mcp KEN_DB=$TMP/ken.db
cd "$TUI" && bun it.ts
