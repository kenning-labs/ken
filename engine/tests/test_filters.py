"""The secret filter: each kind of secret blocks, ordinary data never does, and a blocked write
never reaches the inbox (so never the store, never a model)."""
import json
import time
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
                "AI" + "za" + R + "abc", "1234567890" + ":AA" + R + "Ab1",
                "https://api.telegram.org/bot" + "1234567890" + ":AA" + R + "Ab1/sendMessage",
                "Authorization: FlyV1 " + "fm2_" + R + "+/" + R],
    "private_key": ["-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA", "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
                    "-----BEGIN " + "PRIVATE KEY----- MIIEvQ", "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----"],
    "jwt": ["token " + "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJ" + "zdWIiOiJzYW0ifQ." + R],
    "password": ["db password=hunter2", "passwd: Tr0ub4dor&3", "PWD=bluebird", "the Password: correct-horse-9.",
                 "DB_PASSWORD=hunter2", "POSTGRES_PASSWORD=bluebird", "MYSQL_ROOT_PASSWORD: Tr0ub4dor&3",
                 "dbPassword: hunter2", '{"password": "bluebird"}', "{'passwd': 'bluebird'}",
                 "DATABASE_URL=postgres://app:" + "Xk9vQ2mLp7" + "@db.example.com/app", "https://sam:" + "bluebird@x.example",
                 "password=~hunter2", "password=/x$Ecret", "password=${hunter2", "password=$ecret"],
    "card_number": ["4111111111111111", "card 4111 1111 1111 1111 exp 12/29", "5500-0000-0000-0004",
                    "Amex 3782 822463 10005", "6011000990139424", "2221000000000009",
                    "Diners 30569309025904", "JCB 3530111333300000"],
    "iban": ["GB82WEST12345698765432", "pay DE89 3704 0044 0532 0130 00 today", "NO93 8601 1117 947",
             "IBAN: FR14 2004 1010 0505 0001 3M02 606"],
    "ssn": ["SSN 123-45-6789", "ssn: 078-05-1121"],
    "national_id": ["РНОКПП 3012345678"],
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
    "require_password=true", '{"needs_password": true}', "PGPASSWORD=$DB_PASS", "PWD=$(pwd)", "password: [REDACTED]",
    'The form field "password": required', "Store the team password: 1Password vault",
    "DATABASE_URL=postgres://app:${DB_PASS}@db.example.com/app", "postgres://app:$DB_PASS@db", "ssh://git@github.com:22",
    "http://localhost:8080/@sam",
    # a 3-2-4 number that no one names an SSN; a 13-digit EAN barcode (and the 13-digit Visa form) that passes Luhn
    "invoice 202-11-0001", "EAN 4006381333924", "4222222222222",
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


@pytest.mark.parametrize("sep", ["\u00a0", "\u202f", "\u2009"])
def test_unicode_spaces_full_width_digits_and_zero_width_characters_hide_nothing(sep):
    for text, kind in [(sep.join(["card 4111", "1111", "1111", "1111"]), "card_number"),
                       (sep.join(["DE89", "3704", "0044", "0532", "0130", "00"]), "iban"),
                       ("card \uff14\uff11\uff11\uff11 1111 1111 1111", "card_number"),
                       ("card 41\u200b11 1111 1111 1111", "card_number"), ("pass\u2060word=hunter2", "password"),
                       ("\ufeffcard 4111 11\u200c11 1111 11\u200d11", "card_number")]:
        assert filters.secret(text) == kind, text
        assert filters.secret(json.dumps({"tool": "remember", "args": {"note": text}})) == kind, text   # `\u00a0`


def _both(text):
    """The kind for a text raw and as a typed write (JSON-encoded, after a newline)."""
    return filters.secret(text), filters.secret(json.dumps({"tool": "remember", "args": {"note": "x:\n" + text}}))


def _blocks(kind, texts):
    for t in texts:
        assert _both(t) == (kind, kind), t


def _passes(texts):
    for t in texts:
        assert _both(t) == (None, None), t


def test_code_and_a_zoom_link_are_no_password_but_a_literal_in_code_is():
    _passes(["login(user, password=pw)", 'password=os.getenv("DB_PASSWORD")', "password=settings.DB_PASSWORD",
             "if password == confirm:", "password = getpass()", "https://zoom.us/j/81234567890?pwd=V2xYabc123",
             "connect(host, password=pw, timeout=3)"])
    _blocks("password", ['password = "hunter2"', "password=hunter2!", "login(user, password='hunter2')",
                         "creds (prod): user=sam, password=hunter2, host=db"])


def test_a_ukrainian_or_russian_password_line_blocks():
    _blocks("password", ["Пароль від вайфаю: Kx7#mQ2!", "ПАРОЛЬ=Kx7mQ2", "пароль от почты: Kx7#mQ2!"])
    _passes(["пароль змінено: так", "Новий пароль: потім"])


def test_an_ssn_or_a_ukrainian_id_named_within_100_characters_blocks():
    _blocks("ssn", ['{"social_security_number": "123-45-6789"}', "SSN: 123456789", "SSN 123 45 6789",
                    "soc. sec. 123-45-6789", "user_ssn=123-45-6789", "SSN" + " on file" * 11 + ": 123-45-6789"])
    _blocks("national_id", ["РНОКПП 3012345678", "ІПН: 3012345678", "ИНН 3012345678", "tax id 3012345678",
                            "ідентифікаційний код 3012345678", '{"tax_id": "3012345678"}'])
    _passes(["SSN" + " on file" * 15 + ": 123-45-6789", "order 123456789", "invoice 202-11-0001", "classnotes 123-45-6789",
             "order 3012345678", "ІПН" + " ще не маю" * 12 + " 3012345678", "ІПН: +3801234567"])


@pytest.mark.parametrize("ch", ["\u00ad", "\u200e", "\u200f", "\u202a", "\u202e", "\u2061", "\u2064", "\ufe0f",
                                "\u180e", "\ufe00"])
def test_format_characters_and_variation_selectors_hide_nothing(ch):
    _blocks("card_number", [ch.join(["4111", "1111", "1111", "1111"])])
    _blocks("password", [f"pass{ch}word=hunter2"])


def test_brackets_mask_only_mask_words():
    _blocks("password", ["password: [hunter2]", "password=[s3cr3t]"])
    _passes(["password: [REDACTED]", "password=[hidden]", "password: [removed]", "password=[masked]", "password=[***]",
             "password: [xxx]", "PGPASSWORD=$DB_PASS"])


def test_a_json_schema_or_hidden_after_a_quoted_key_is_no_password():
    _passes(['{"password": {"type": "string"}}', '{"password": ["required", "min:8"]}',
             'the field "password": hidden by default'])
    _blocks("password", ['{"password": "bluebird"}', '"password": hunter2'])


def test_card_groups_split_by_space_runs_tabs_dots_or_mixed_block():
    _blocks("card_number", ["4111 1111  1111 1111", "4111.1111.1111.1111", "4111\t1111\t1111\t1111",
                            "4111 1111-1111.1111", "Amex 3782  822463  10005"])
    _passes(["4111.1111.1111.1112", "v1.2.3.4", "2026.11.03", "1234.4111.1111.1111.1111"])


def test_json_keys_are_read():
    links = [{"kind": "person", "name": "sam", "note:\n4111 1111 1111 1111": 1}]
    assert filters.secret(json.dumps({"tool": "remember", "args": {"note": "x", "links": links}})) == "card_number"


def test_every_pattern_is_linear_on_a_256_kb_adversarial_text():
    n = 256 * 1024
    for text in [("sk-" * n)[:n], ("eyJ-" * n)[:n], ("password: " * n)[:n], "4111 " * (n // 5),
                 ("1234567890:A" * n)[:n], ("://a:" * n)[:n], ("123-45-" * n)[:n], "DE89 " * (4 * n // 5)]:
        start = time.perf_counter()
        assert filters.secret(text) is None
        assert time.perf_counter() - start < 1, text[:12]
    real = "sk-" + "proj-" + R + R
    assert filters.secret(("sk-" * n)[:n] + " " + real) == "api_key"
    assert filters.secret("eyJ-" * 1000 + " " + SECRETS["jwt"][0]) == "jwt"


def test_json_nested_too_deep_does_not_raise():
    for depth in (999, 100_000):
        assert filters.secret("[" * depth + "]" * depth) is None
    assert filters.secret("[" * 999 + '"card 4111 1111 1111 1111"' + "]" * 999) == "card_number"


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
