"""The secret filter: Ken never stores a text that holds a secret and never sends one to a model.
`secret()` names the first kind of secret it finds, never the value. The list is short and strict
on purpose, because a false positive blocks a real write. Emails and phone numbers pass: contacts
are core data. Texts arrive raw or JSON-encoded (a typed write), so no pattern relies on newlines
or on quotes."""
from __future__ import annotations

import re

_API_KEY = re.compile(
    r"\b(?:sk-(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}"   # OpenAI, Anthropic: random, not a slug
    r"|xai-[A-Za-z0-9]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,}"
    r"|(?:AKIA|ASIA)[0-9A-Z]{16}\b|xox[abposr]-[A-Za-z0-9-]{10,}|[rs]k_live_[A-Za-z0-9]{20,}|AIza[\w-]{35})")
_PRIVATE_KEY = re.compile(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----")
_JWT = re.compile(r"\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+")
_PASSWORD = re.compile(r"\b(?:password|passwd|pwd)[ \t]*([:=])[ \t]*([^\s\"'\\]+)", re.IGNORECASE)
# 13-19 digits: in one run, in groups of 4 (4-4-4-4, 4-4-4-4-3) or the 4-6-5 of Amex; never after a
# `+` (a phone number) or inside a decimal
_CARD = re.compile(r"(?<![\w+])(?<!\d\.)(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{3})?"
                   r"|\d{4}([ -])\d{6}\2\d{5})(?!\w|\.\d)")
_SSN = re.compile(r"(?<![\w-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])")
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


def _password(text: str) -> bool:
    """`password=x`, `passwd: x`, `pwd=x`. After `:` (prose: "Wi-Fi password: ask Sam") only a
    value of 4+ characters that is not one plain word blocks."""
    for m in _PASSWORD.finditer(text):
        value = m[2].rstrip(".,;:!?)")
        if value and (m[1] == "=" or (len(value) >= 4 and not value.isalpha())):
            return True
    return False


def _luhn(digits: str) -> bool:
    return sum(sum(divmod(int(d) * (1 + i % 2), 10)) for i, d in enumerate(reversed(digits))) % 10 == 0


def _card(text: str) -> bool:
    """A card number passes Luhn and starts with 2-6 (Mastercard, Amex, Diners, JCB, Visa, Discover,
    UnionPay); ids and timestamps that start with 1 never block."""
    for m in _CARD.finditer(text):
        digits = re.sub(r"\D", "", m[0])
        if digits[0] in "23456" and _luhn(digits):
            return True
    return False


def _iban(text: str) -> bool:
    """A known country, that country's length (printed in groups or in one run) and mod 97 = 1."""
    for m in _IBAN_START.finditer(text):
        n = _IBAN_LEN.get(m[1])
        rest = n and re.match(rf"(?: ?[A-Z0-9]){{{n - 4}}}(?![A-Z0-9])", text[m.end():])
        if rest:
            iban = m[0] + rest[0].replace(" ", "")
            if int("".join(str(int(c, 36)) for c in iban[4:] + iban[:4])) % 97 == 1:
                return True
    return False


_CHECKS = (("api_key", _API_KEY.search), ("private_key", _PRIVATE_KEY.search), ("jwt", _JWT.search),
           ("password", _password), ("card_number", _card), ("iban", _iban), ("ssn", _SSN.search))


def secret(*texts: object) -> str | None:
    """The first kind of secret in any of `texts` (api_key, private_key, jwt, password, card_number,
    iban, ssn), or None. Values that are not strings are skipped."""
    return next((kind for t in texts if isinstance(t, str) for kind, found in _CHECKS if found(t)), None)
