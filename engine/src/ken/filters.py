"""The secret filter: Ken never stores a text that holds a secret and never sends one to a model.
`secret()` names the first kind of secret it finds, never the value. The list is short and strict
on purpose, because a false positive blocks a real write. Emails and phone numbers pass: contacts
are core data. Texts arrive raw or JSON-encoded (a typed write). A JSON text is read raw and as
its decoded strings (keys too), because an escape such as `\\n` hides a word boundary. Each text is
NFKC-normalized and stripped of zero-width characters first, so a no-break space between card groups
or full-width digits hide nothing. Every pattern is linear in the text: no start inside a run."""
from __future__ import annotations

import json
import re
import unicodedata

# `(?<![\w-])`, not `\b`: a `\b` starts a new scan at each `sk-` or `eyJ` after a `-` (quadratic)
_API_KEY = re.compile(
    r"(?<![\w-])(?:sk-(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}"   # OpenAI, Anthropic: random, not a slug
    r"|xai-[A-Za-z0-9]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,}"
    r"|(?:AKIA|ASIA)[0-9A-Z]{16}\b|xox[abposr]-[A-Za-z0-9-]{10,}|[rs]k_live_[A-Za-z0-9]{20,}|AIza[\w-]{35}"
    r"|FlyV1 fm\d_[\w+/=-]{20,})"
    r"|(?<!\d)\d{8,10}:AA[\w-]{33,}")             # a Telegram bot token, also inside a `/bot<token>/` URL
_PRIVATE_KEY = re.compile(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----")
_JWT = re.compile(r"(?<![\w-])eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+")
# `DB_PASSWORD=`, `dbPassword:` and JSON `"password": "…"` count, so no word boundary on the left
_PASSWORD = re.compile(r"(password|passwd|pwd)([\\\"']*)[ \t]*([:=])[ \t]*[\\\"']*(<[^<>\n]*>|[^\s\"'\\]+)",
                       re.IGNORECASE)
_URL_PASSWORD = re.compile(r"://[^\s:/@]*:([^\s/@]+)@")      # scheme://user:PASS@host
# a value that is no password: a mask, a template, a shell variable, a word for "none" or "yes/no", the
# 1Password app; trailing punctuation allowed
_PLACEHOLDER = re.compile(r"(?:\*+|<[^<>]*>|\[[^\[\]]*\]|\$\{[^}]*\}|\$\([^()]*\)|(?-i:\$[A-Z_][A-Z0-9_]*)"
                          r"|none|null|true|false|required|redacted|1password)[.,;:!?)\]}]*", re.IGNORECASE)
# 13-19 digits: in one run, in groups of 4 (4-4-4-4, 4-4-4-4-3) or the 4-6-5 of Amex; never after a
# `+` (a phone number) or inside a decimal
_CARD = re.compile(r"(?<![\w+])(?<!\d\.)(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{3})?"
                   r"|\d{4}([ -])\d{6}\2\d{5})(?!\w|\.\d)")
_SSN = re.compile(r"(?<![\w-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])")
_SSN_WORD = re.compile(r"\bssn|social[ -]?security", re.IGNORECASE)
_IBAN_START = re.compile(r"\b([A-Z]{2})\d\d")
_IBAN_LEN = {
    "AD": 24, "AE": 23, "AL": 28, "AT": 20, "AZ": 28, "BA": 20, "BE": 16, "BG": 22, "BH": 22, "BI": 27,
    "BR": 29, "BY": 28, "CH": 21, "CR": 22, "CY": 28, "CZ": 24, "DE": 22, "DJ": 27, "DK": 18, "DO": 28,
    "EE": 20, "EG": 29, "ES": 24, "FI": 18, "FK": 18, "FO": 18, "FR": 27, "GB": 22, "GE": 22, "GI": 23,
    "GL": 18, "GR": 27, "GT": 28, "HR": 21, "HU": 28, "IE": 22, "IL": 23, "IQ": 23, "IS": 26, "IT": 27,
    "JO": 30, "KW": 30, "KZ": 20, "LB": 28, "LC": 32, "LI": 21, "LT": 20, "LU": 20, "LV": 21, "LY": 25,
    "MC": 27, "MD": 24, "ME": 22, "MK": 19, "MN": 20, "MR": 27, "MT": 31, "MU": 30, "NI": 28, "NL": 18,
    "NO": 15, "OM": 23, "PK": 24, "PL": 28, "PS": 29, "PT": 25, "QA": 29, "RO": 24, "RS": 22, "RU": 33,
    "SA": 24, "SC": 31, "SD": 18, "SE": 24, "SI": 19, "SK": 24, "SM": 27, "SO": 23, "ST": 25, "SV": 28,
    "TL": 23, "TN": 24, "TR": 26, "UA": 29, "VA": 22, "VG": 24, "XK": 20, "YE": 30}
_IBAN_REST = {n: re.compile(rf"(?: ?[A-Z0-9]){{{n - 4}}}(?![A-Z0-9])") for n in set(_IBAN_LEN.values())}
_INVISIBLE = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\ufeff"))


def _password(text: str) -> bool:
    """`password=x`, `passwd: x`, `pwd=x`, `"password": "x"`, `scheme://user:x@host`. After a bare `:`
    (prose: "Wi-Fi password: ask Sam") only a value of 4+ characters that is not one plain word blocks.
    A placeholder (`****`, `<redacted>`, `[REDACTED]`, `${DB_PASS}`, `$DB_PASS`, `$(pwd)`, None, true)
    never blocks, nor a path after `pwd` (PWD=/Users/sam)."""
    for m in _PASSWORD.finditer(text):
        value = m[4].rstrip(".,;:!?)]}")
        if not value or _PLACEHOLDER.fullmatch(m[4]) or (m[1].lower() == "pwd" and value[0] in "/~"):
            continue
        if m[2] or m[3] == "=" or (len(value) >= 4 and not value.isalpha()):
            return True
    return any(not _PLACEHOLDER.fullmatch(m[1]) for m in _URL_PASSWORD.finditer(text))


def _luhn(digits: str) -> bool:
    return sum(sum(divmod(int(d) * (1 + i % 2), 10)) for i, d in enumerate(reversed(digits))) % 10 == 0


def _brand(d: str) -> bool:
    """A card brand's prefix and length: Visa, Mastercard, Amex, Discover, JCB, Diners. Other long
    numbers (e-tickets, IMEIs, ids) never block, even when they pass Luhn."""
    n = len(d)
    return ((d[0] == "4" and n in (16, 19))                 # not 13: EAN-13 barcodes
            or (n == 16 and ("51" <= d[:2] <= "55" or "2221" <= d[:4] <= "2720"))
            or (n == 15 and d[:2] in ("34", "37"))
            or (16 <= n <= 19 and d.startswith(("6011", "65", "35")))
            or (n == 14 and d[:2] in ("30", "36", "38")))


def _card(text: str) -> bool:
    """A card brand's prefix and length, and Luhn."""
    for m in _CARD.finditer(text):
        digits = re.sub(r"\D", "", m[0])
        if _brand(digits) and _luhn(digits):
            return True
    return False


def _iban(text: str) -> bool:
    """A known country, that country's length (printed in groups or in one run) and mod 97 = 1."""
    for m in _IBAN_START.finditer(text):
        n = _IBAN_LEN.get(m[1])
        rest = n and _IBAN_REST[n].match(text, m.end())
        if rest:
            iban = m[0] + rest[0].replace(" ", "")
            if int("".join(str(int(c, 36)) for c in iban[4:] + iban[:4])) % 97 == 1:
                return True
    return False


def _ssn(text: str) -> bool:
    """A dashed SSN in the valid ranges, named as one nearby: a bare 3-2-4 number is as often an
    invoice or a case number."""
    return any(_SSN_WORD.search(text, max(0, m.start() - 40), m.end() + 20) for m in _SSN.finditer(text))


_CHECKS = (("api_key", _API_KEY.search), ("private_key", _PRIVATE_KEY.search), ("jwt", _JWT.search),
           ("password", _password), ("card_number", _card), ("iban", _iban), ("ssn", _ssn))


def _strings(v: object):
    """Every string inside a decoded JSON value, dict keys too. A stack, not recursion: `[[[…]]]` nests deep."""
    stack = [v]
    while stack:
        x = stack.pop()
        if isinstance(x, str):
            yield x
        elif isinstance(x, dict):
            stack += [*x, *x.values()]
        elif isinstance(x, list):
            stack += x


def _decoded(t: str):
    """The text itself, then its strings when it is JSON, each normalized: NFKC, no zero-width characters."""
    yield unicodedata.normalize("NFKC", t).translate(_INVISIBLE)
    try:
        values = json.loads(t)
    except (ValueError, RecursionError):  # ponytail: JSON nested past the recursion limit (~1000 deep) is
        return                            # read raw only; decode it without recursion if that matters
    for s in _strings(values):
        yield unicodedata.normalize("NFKC", s).translate(_INVISIBLE)


def secret(*texts: object) -> str | None:
    """The first kind of secret in any of `texts` (api_key, private_key, jwt, password, card_number,
    iban, ssn), or None. Values that are not strings are skipped."""
    return next((kind for t in texts if isinstance(t, str) for s in _decoded(t)
                 for kind, found in _CHECKS if found(s)), None)
