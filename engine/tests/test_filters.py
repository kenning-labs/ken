"""The secret filter: each kind of secret blocks, ordinary data never does, and a blocked write
never reaches the inbox (so never the store, never a model)."""
import json
import uuid

import pytest

from ken import db, evals, filters, mcp_server, principals
from ken.consent import gate
from ken.contracts import Evidence, Proposal
from ken.conversation import bus

# fictional values, built from parts so the repo holds no secret-shaped literal (CI runs gitleaks)
R = "Q7mZ2kLp9XvB4nWc8TdR1yHs6JfG3aEu"
SECRETS = {
    "api_key": ["sk-" + "proj-" + R + R, "sk-" + "ant-api03-" + R + R, "xai-" + R + R, "gh" + "p_" + R + "Ab12",
                "github_" + "pat_" + R + "_" + R, "AK" + "IAZ3QX7MLP2VWB4NTC", "xo" + "xb-123456789012-" + R,
                "AI" + "za" + R + "abc"],
    "private_key": ["-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA", "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
                    "-----BEGIN " + "PRIVATE KEY----- MIIEvQ", "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----"],
    "jwt": ["token " + "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJ" + "zdWIiOiJzYW0ifQ." + R],
    "password": ["db password=hunter2", "passwd: Tr0ub4dor&3", "PWD=bluebird", "the Password: correct-horse-9.",
                 "DB_PASSWORD=hunter2", "POSTGRES_PASSWORD=bluebird", "MYSQL_ROOT_PASSWORD: Tr0ub4dor&3",
                 "dbPassword: hunter2", '{"password": "bluebird"}', "{'passwd': 'bluebird'}"],
    "card_number": ["4111111111111111", "card 4111 1111 1111 1111 exp 12/29", "5500-0000-0000-0004",
                    "Amex 3782 822463 10005", "6011000990139424", "4222222222222", "2221000000000009",
                    "Diners 30569309025904", "JCB 3530111333300000"],
    "iban": ["GB82WEST12345698765432", "pay DE89 3704 0044 0532 0130 00 today", "NO93 8601 1117 947",
             "IBAN: FR14 2004 1010 0505 0001 3M02 606"],
    "ssn": ["SSN 123-45-6789", "ssn: 078-05-1121"],
}
CLEAN = [
    "https://github.com/acme/crumbly/pull/314?tab=files#diff-3f2a9c",
    "https://example.com/blog/sk-tooling-and-infrastructure-migration-plan-v2",
    "https://calendar.example.com/event?eid=MTIzNDU2Nzg5MDEyMzQ1Ng&ctz=Europe/Lisbon",
    "commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39", "merged as e5f6a7b8", "ruth.vandalen@example.com",
    "+1 415 555 0132", "+4915123456789", "+380 67 123 4567", "(415) 555-0132", "0044 20 7946 0958", "415-555-0132",
    "Reset the Wi-Fi password: ask Sam", "password: done.", "change the password: TBD", "ran pwd in the repo",
    "trip 2026-11-03 2026-11-17", "at 1767225600000", "p = 0.4111111111111111", "order JD014600006281230704",
    "ISBN 978-3-16-148410-0", "GB82WEST12345698765433", "000-12-3456", "666-12-3456", "912-34-5678",
    "4111111111111112", "1234567890123456", "eyJ alone. eyJ. twice", "sk-learn", "AKIA is a prefix",
    "-----BEGIN PUBLIC KEY-----", "-----BEGIN CERTIFICATE-----",
    # placeholders, not passwords
    "PWD=/Users/sam/dev/ken", "pwd: ~/dev", "password=None", "password=null", '{"password": null}',
    "password=${DB_PASS}", "password: ********", "password: <redacted>", "DB_PASSWORD=<your password here>",
    # long numbers that pass Luhn but are no card brand's prefix and length: IMEI, e-ticket, ids
    "IMEI 356938035643809", "e-ticket 2201234567008", "ref 6012345678000003", "id 412345678900003",
    "order 5123456789000000002",
]


@pytest.mark.parametrize("kind,text", [(k, t) for k, ts in SECRETS.items() for t in ts])
def test_each_kind_of_secret_is_named_raw_and_json_encoded(kind, text):
    assert filters.secret(text) == kind
    assert filters.secret(json.dumps({"tool": "remember", "args": {"note": text}})) == kind   # a typed write
    # JSON writes a newline as `\n`: its `n` must not hide the secret behind it
    assert filters.secret(json.dumps({"tool": "remember", "args": {"note": "Sam's note:\n" + text}})) == kind


@pytest.mark.parametrize("text", CLEAN)
def test_ordinary_data_never_blocks(text):
    assert filters.secret(text) is None and filters.secret(json.dumps({"text": text})) is None


def test_ids_and_every_eval_case_pass():
    for _ in range(500):
        u = uuid.uuid4()
        assert filters.secret(str(u), u.hex, str(u).upper()) is None
    cases = [c for p in sorted(evals.CASES_DIR.glob("*.jsonl")) for c in evals.load_cases(p)]
    assert len(cases) > 20
    for case in cases:
        assert filters.secret(json.dumps(case), json.dumps(case, ensure_ascii=False), case.get("report")) is None, case["id"]


def test_only_strings_are_read():
    assert filters.secret(None, 4111111111111111, {"k": "x"}, "fine") is None


async def test_a_secret_never_reaches_the_inbox_from_any_write(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    key = "gh" + "p_" + R + "Ab12"
    out = json.loads(await mcp_server.tell(f"deploy key is {key}", "codex", timeout=1))
    assert out["outcome"] == "secret_blocked" and out["secret"] == "api_key" and key not in json.dumps(out)
    out = json.loads(await mcp_server.typed("add_task", {"text": "pay card 4111 1111 1111 1111"}, timeout=1))
    assert (out["outcome"], out["secret"]) == ("secret_blocked", "card_number")
    out = json.loads(await mcp_server.typed("remember", {"note": "Sam's card:\n4111 1111 1111 1111"}, timeout=1))
    assert (out["outcome"], out["secret"]) == ("secret_blocked", "card_number")
    out = json.loads(await mcp_server.typed("log_event", {"text": "met Sam"}, ref="https://x.example/?t=" + key, timeout=1))
    assert out["outcome"] == "secret_blocked"                                # a meta value is read too
    assert "blocked" in await mcp_server.reply_to("my SSN is 123-45-6789", "mcp:user", timeout=1)   # POST /
    await gate.apply(Proposal(intent="structured:people.sam", content="Sam is my manager",
                              evidence=[Evidence(ref="x", source="user")]), conversation_id=bus.MAIN, author="kip")
    (card,) = await mcp_server.pending_cards()
    out = json.loads(await mcp_server.decide(card["card_id"], True, edited="Sam, passwd: Tr0ub4dor&3", timeout=1))
    assert (out["outcome"], out["secret"]) == ("secret_blocked", "password")
    assert [c["card_id"] for c in await mcp_server.pending_cards()] == [card["card_id"]]   # the card still waits
    assert await bus.take_unhandled_actions() == []
    out = json.loads(await mcp_server.tell("finished the LICENSE task", "codex", timeout=0.1))
    assert out["outcome"] == "queued"                                        # a clean text still posts


async def test_the_read_log_keeps_only_the_kind_of_a_secret(tmp_path):
    db.configure(str(tmp_path / "ken.db"))
    await db.init_db()
    await principals.log_read("coder", "find", {"query": "Sam's card:\n4111 1111 1111 1111"})
    await principals.log_read("coder", "find", {"query": "launch notes"})
    async with db.get_db() as c:
        rows = [r["args"] for r in await (await c.execute("SELECT args FROM read_log ORDER BY rowid")).fetchall()]
    assert [json.loads(a) for a in rows] == [{"secret": "card_number"}, {"query": "launch notes"}]
