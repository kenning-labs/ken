"""Kinds that agents define: record kinds beyond the built-in ones (an idea, an x_post). An agent proposes
one with `define_kind`; it is a card, and only the owner's yes saves it, as the record `kinds.<plural>`
whose content is the definition as JSON. A record of a defined kind keeps its fields as JSON in `content`,
so history, search, `as_of` and forget work as for any record.

The gate checks every write to a defined kind, and every definition, with `check` — and no judge: the key
of a typed record is exact, so there is nothing fuzzy to collapse. Plain `read` / `propose` rights cover the
defined kinds; a token scoped to some kinds (`read:people`) never sees or writes them."""
from __future__ import annotations

import json
import re
from contextvars import ContextVar
from datetime import date

from .contracts import NOUN
from .memory import store
from .util import display_name, slug

TYPES = ("text", "url", "date", "enum", "ref")
MAX_FIELDS = 20
MAX_TEXT = 2000
MAX_VALUES = 50
_NAME = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_URL = re.compile(r"^https?://\S+$", re.IGNORECASE)
# the built-in kinds a ref may point to (records with a name), and the words a defined kind never takes:
# the built-in kinds and their nouns, the kinds on Ken's roadmap, the Ledger's own words and the rights' words
REF_BUILT_IN = ("people", "projects", "assets", "decisions", "preferences", "facts")
RESERVED = frozenset({*NOUN, *NOUN.values(), "tasks", "task", "events", "event", "kinds", "kind", "commitments",
                      "commitment", "rules", "rule", "orgs", "org", "goals", "goal", "deals", "deal", "pattern",
                      "notes", "cards", "card", "changes", "change", "links", "link", "inbox", "turns", "turn",
                      "principals", "principal", "tokens", "token", "any", "batch", "ledger"})
# set while a caller without plain `read` proposes: a ref is not looked up then, so an answer never tells it
# whether a named record exists; the owner's yes checks the ref (the gate checks again on approval)
BLIND: ContextVar[bool] = ContextVar("ken_kinds_blind", default=False)


async def defined() -> dict[str, dict]:
    """The defined kinds: {plural: {one, description, fields}}. It also teaches NOUN each kind's noun, so a
    card says "Save idea" and who_is takes kind="idea".
    ponytail: NOUN learns the nouns per process, on each read; a kind is never forgotten, so none goes stale."""
    out = {}
    for e in await store.get_structured("kinds."):
        try:
            d = json.loads(e.content)
        except ValueError:
            continue
        if isinstance(d, dict) and isinstance(d.get("fields"), dict):
            out[e.kind.split(".", 1)[1]] = d
    NOUN.update({ns: str(d.get("one") or ns) for ns, d in out.items()})
    return out


def plain(kind: str, content: str | None, kinds: dict[str, dict]) -> str | None:
    """A definition (kinds.<plural>) or a record of a defined kind as words, for a card that a person or an
    agent reads: 'Kind "idea" (Ideas): ... Fields: title (text, required); ...' or 'title: Agents forget;
    status: new'. The stored content stays JSON. Any other content, or one that does not parse, is as it was."""
    ns = kind.split(".", 1)[0]
    if content is None or ":" in kind or (ns != "kinds" and ns not in kinds):
        return content
    try:
        d = json.loads(content)
    except ValueError:
        return content
    if not isinstance(d, dict):
        return content
    if ns == "kinds":
        def spec(s: dict) -> str:
            t = {"ref": f"ref to {s.get('to')}", "enum": "enum: " + " | ".join(map(str, s.get("values") or []))}
            return t.get(s.get("type"), str(s.get("type"))) + (", required" if s.get("required") else "")
        fields = d.get("fields") if isinstance(d.get("fields"), dict) else {}
        return (f'Kind "{d.get("one")}" ({display_name(kind)}): {str(d.get("description") or "").rstrip(". ")}. '
                "Fields: " + "; ".join(f"{f} ({spec(s if isinstance(s, dict) else {})})" for f, s in fields.items()) + ".")
    order = [f for f in kinds[ns]["fields"] if f in d] + [f for f in d if f not in kinds[ns]["fields"]]
    ref = {f for f, s in kinds[ns]["fields"].items() if s.get("type") == "ref"}
    return "; ".join(f"{f}: {display_name(str(d[f])) if f in ref else d[f]}" for f in order)


def ns_of(word: str, kinds: dict[str, dict]) -> str | None:
    """A defined kind by its plural or its noun ('ideas' or 'idea'), else None."""
    w = str(word or "").strip().lower()
    return w if w in kinds else next((ns for ns, d in kinds.items() if d.get("one") == w), None)


async def check(kind: str, content: str, kinds: dict[str, dict]) -> tuple[str, str]:
    """A write to `kind` (kinds.<plural>: a definition; <plural>.<slug>: a record of a defined kind) ->
    (the content to store, "") or ("", why it is refused). The reason names fields and types only, never a
    record: a write-only caller reads it."""
    ns, _, name = kind.partition(".")
    try:
        value = json.loads(content)
    except ValueError:
        return "", "the content is not a JSON object"
    if ns == "kinds":
        clean, err = _definition(name, value, kinds)
        return (json.dumps(clean, ensure_ascii=False), "") if not err else ("", err)
    held = next((e for e in await store.get_structured(kind) if e.kind == kind), None)
    try:
        held = json.loads(held.content) if held else {}
    except ValueError:
        held = {}
    clean, err = await _record(kinds[ns], value, held if isinstance(held, dict) else {})
    return (json.dumps(clean, ensure_ascii=False, sort_keys=True), "") if not err else ("", err)


def _definition(plural: str, d, kinds: dict[str, dict]) -> tuple[dict, str]:
    if not isinstance(d, dict):
        return {}, "a definition is a JSON object {one, description, fields}"
    one = str(d.get("one") or "").strip().lower()
    for word in (plural, one):
        if not _NAME.match(word):
            return {}, f"bad name: {word!r} (lowercase letters, digits and _, starting with a letter)"
        if word in RESERVED:
            return {}, f"reserved name: {word}"
    taken = {w for ns, k in kinds.items() if ns != plural for w in (ns, k.get("one"))}
    if plural in taken or one in taken:
        return {}, f"name taken by another kind: {one if one in taken else plural}"
    desc = d.get("description")
    if not isinstance(desc, str) or not desc.strip() or len(desc) > 500:
        return {}, "description: one sentence (500 characters at most)"
    fields = d.get("fields")
    if not isinstance(fields, dict) or not 0 < len(fields) <= MAX_FIELDS:
        return {}, f"fields: a JSON object of 1 to {MAX_FIELDS} fields"
    # what a ref may point to, by plural or noun: a built-in kind with named records, a defined kind, this one
    targets = {**{ns: NOUN.get(ns) for ns in REF_BUILT_IN}, **{ns: k.get("one") for ns, k in kinds.items()}, plural: one}
    clean: dict = {}
    for f, spec in fields.items():
        if not _NAME.match(str(f)):
            return {}, f"bad field name: {str(f)[:40]!r}"
        if not isinstance(spec, dict) or spec.get("type") not in TYPES:
            return {}, f"{f}: type must be one of {', '.join(TYPES)}"
        if set(spec) - {"type", "required", "values", "to"}:
            return {}, f"{f}: unknown key {min(set(spec) - {'type', 'required', 'values', 'to'})!r}"
        out = {"type": spec["type"], **({"required": True} if spec.get("required") is True else {})}
        if spec["type"] == "enum":
            vals = spec.get("values")
            if (not isinstance(vals, list) or not 0 < len(vals) <= MAX_VALUES or len(set(map(str, vals))) != len(vals)
                    or not all(isinstance(v, str) and v.strip() and len(v) <= 80 for v in vals)):
                return {}, f"{f}: an enum needs `values`, a list of 1 to {MAX_VALUES} different words"
            out["values"] = vals
        if spec["type"] == "ref":
            want = str(spec.get("to") or "").strip().lower()
            to = next((ns for ns, noun in targets.items() if want in (ns, noun)), None)
            if to is None:
                return {}, f"{f}: a ref needs `to`, one of {', '.join(sorted(targets))}"
            out["to"] = to
        clean[f] = out
    return {"one": one, "description": desc.strip(), "fields": clean}, ""


async def _record(kind: dict, fields, held: dict) -> tuple[dict, str]:
    """`fields` = the whole record after the write; `held` = the stored one. A value the record already holds
    stays as it is (a ref whose record was forgotten since never blocks a later write); a new one is checked."""
    if not isinstance(fields, dict):
        return {}, "fields must be a JSON object"
    spec = kind["fields"]
    errs = [f"unknown field: {f}" for f in fields if f not in spec]
    clean: dict = {}
    for f, v in fields.items():
        if f not in spec:
            continue
        if f in held and held[f] == v:
            clean[f] = v
            continue
        t = spec[f]["type"]
        if not isinstance(v, str) or not v.strip():
            errs.append(f"{f} must be a non-empty string ({t})")
            continue
        v = v.strip()
        if len(v) > MAX_TEXT:
            errs.append(f"{f} is too long ({MAX_TEXT} characters at most)")
        elif t == "url" and not _URL.match(v):
            errs.append(f"bad url: {f}")
        elif t == "date" and not _is_date(v):
            errs.append(f"bad date: {f} (YYYY-MM-DD)")
        elif t == "enum" and v not in spec[f]["values"]:
            errs.append(f"bad value: {f} (one of {', '.join(spec[f]['values'])})")
        elif t == "ref":
            to = spec[f]["to"]
            target = v if v.startswith(to + ".") else f"{to}.{slug(v)}"
            if not BLIND.get() and not any(e.kind == target for e in await store.get_structured(target)):
                errs.append(f"bad ref: {f}")      # never the name: a write-only caller reads this
            v = target
        clean[f] = v
    missing = [f for f, s in spec.items() if s.get("required") and f not in fields]
    if missing:
        errs.append("missing required: " + ", ".join(missing))
    return (clean, "") if not errs else ({}, "; ".join(errs))


def _is_date(v: str) -> bool:
    try:
        return len(v) == 10 and bool(date.fromisoformat(v))
    except ValueError:
        return False
