// Home's data, from the engine's reads: who changed what since you left (changes), what waits for you
// (pending), what is due (tasks), plus what you did on this page. Pure functions: the screens draw them.
import type { Card, Change, Commitment } from "../api";
import type { Actor, IconName } from "../parts";
import { dateOnly, dayKey, dayLabel, hm, parseLocal } from "../time";

/** What you did on this page: your answers and your ticks. Kept until the page reloads. */
export interface Answer {
  card: Card;
  yes: boolean;
  at: number;
}
export interface Session {
  answers: Record<string, Answer>; // answers Ken took: applied, rejected or queued
  ticks: Record<string, number>;
  gone: Record<string, Card>; // cards closed with no answer of yours: another client answered, or Ken asks again
}

export const YOU: Actor = { key: "you", kind: "you", name: "You" };
export const KEN: Actor = { key: "ken", kind: "ken", name: "Ken" };
const UNKNOWN: Actor = { key: "unknown", kind: "unknown", name: "Unknown" };

/** A change's or a card's principal as a face: the owner is You, 'ken' is Ken itself, any other is an
 *  agent. An agent's key is `agent:<id>`, so an agent named "ken", "you" or "due" keeps its own lane. */
export function actorOf(who: string | null | undefined, by?: string | null): Actor {
  if (by === "owner" || (!by && who === "owner")) return YOU;
  if (by === "ken" || (!by && who === "ken")) return KEN;
  return who ? { key: `agent:${who}`, kind: "agent", name: who } : UNKNOWN;
}

/** Who asks on a card: the agent whose write raised it, else Ken (the judge, or the maintainer). */
export const askerOf = (card: Card): Actor => (card.who && card.who !== "owner" ? actorOf(card.who) : KEN);

/** A commitment's owner as a face: null is you. */
export function ownerOf(t: Commitment): Actor {
  if (!t.owner) return YOU;
  return t.owner_type === "agent" ? { key: `agent:${t.owner}`, kind: "agent", name: t.owner } : { key: `person:${t.owner}`, kind: "person", name: t.owner };
}

/** A card's short name, for a chip: the named record ("X post format"), else the record its kind
 *  names ("retire:facts.rent" is "rent"), else the proposed text. Names keep their case. */
export const cardLabel = (c: Card) => {
  const rec = /^(?:(?:retire|links|identity):)?[a-z]+\.([^:]+)/.exec(c.kind)?.[1];
  return c.subject || rec?.replace(/_/g, " ") || c.question;
};

/** The icon of a kind: a namespace ("people") or a card's kind ("task:…", "people.nina"). */
export function iconOf(kind: string): IconName {
  const k = kind.split(/[.:]/, 2);
  const ns = k[0] === "identity" || k[0] === "links" || k[0] === "retire" ? (k[1] ?? "") : k[0]!;
  return ns === "tasks" || ns === "task" || ns === "act" ? "commitment" : ns === "people" ? "person"
    : ns === "projects" ? "project" : ns === "assets" ? "asset" : ns === "preferences" || ns === "facts" ? "rule" : "plus";
}

export type St = "in" | "wait" | "no" | "late" | "due";
export type Zone = "before" | "axis" | "later";

/** One thing on the timeline: a change, a card, or a commitment that is due. */
export interface Item {
  key: string;
  lane: string;
  m: number;
  zone: Zone;
  actor: Actor;
  label: string; // the chip
  entry: string; // the whole name, in the popover
  icon: IconName;
  st: St;
  verb: string;
  status: string;
  card?: Card; // waits for you: opens the card
  task?: Commitment; // due and open: Mark done
}

export interface Lane {
  key: string;
  actor: Actor | null; // null: the Due lane
  items: Item[];
}

const VERB: Record<string, string> = {
  created: "added", updated: "changed", done: "marked done", dropped: "dropped", rescheduled: "moved",
  assigned: "assigned", linked: "linked", unlinked: "unlinked", forgotten: "forgot",
};
const ANSWER: Record<string, [string, string]> = {
  yes: ["said yes to", "You said yes"], no: ["said no to", "You said no"],
  not_same: ["said not the same to", "Ken asks again, as a new record"], failed: ["said yes to", "Nothing could do it"],
};

/** "You said yes · 07:30": an answer on its card's own item, as a change row or as given on this page. */
const said = (yes: boolean, at: number) => `You said ${yes ? "yes" : "no"} · ${hm(at)}`;

export function buildLanes(a: {
  changes: Change[];
  cards: Card[];
  tasks: Commitment[];
  session: Session;
  since: number;
  now: number;
}): Lane[] {
  const items: Item[] = [];
  const zone = (m: number): Zone => (m < a.since ? "before" : m > a.now ? "later" : "axis");
  const add = (it: Omit<Item, "zone">) => items.push({ ...it, zone: zone(it.m) });

  // an answer goes on the item its card wrote or raised, not on a second chip: "You said yes · 07:30"
  const writes = new Set(a.changes.filter((c) => c.change !== "answered" && c.card_id).map((c) => c.card_id));
  const answers = new Map(a.changes.filter((c) => c.change === "answered" && c.card_id).map((c) => [c.card_id, c]));
  a.changes.forEach((c, i) => {
    if (c.change === "answered" && c.card_id && writes.has(c.card_id)) return;
    const actor = actorOf(c.who, c.by);
    const ans = c.change === "answered" ? ANSWER[c.answer ?? ""] ?? [`answered ${c.answer}`, ""] : null;
    const no = c.change === "dropped" || c.change === "forgotten" || c.answer === "no";
    const via = c.change !== "answered" && c.card_id ? answers.get(c.card_id) : undefined;
    add({
      key: `c${i}`, lane: actor.key, m: parseLocal(c.at), actor, label: c.entry, entry: c.entry, icon: iconOf(c.kind),
      st: no ? "no" : "in",
      verb: ans ? ans[0] : VERB[c.change] ?? c.change,
      status: via ? said(via.answer !== "no", parseLocal(via.at))
        : ans ? ans[1] : c.change === "dropped" ? "Dropped" : c.change === "forgotten" ? "Forgotten" : "In the ledger",
    });
  });

  // the cards that wait, and the ones you answered here: a wait turns solid (yes) or struck (no) in place
  const answered = Object.values(a.session.answers);
  const cards = [...a.cards.filter((c) => !a.session.answers[c.card_id] && !a.session.gone[c.card_id]), ...answered.map((x) => x.card)];
  for (const card of cards) {
    if (!card.at) continue;
    const ans = a.session.answers[card.card_id];
    const actor = askerOf(card);
    add({
      key: `k${card.card_id}`, lane: actor.key, m: parseLocal(card.at), actor, label: cardLabel(card),
      entry: cardLabel(card), icon: iconOf(card.kind),
      st: !ans ? "wait" : ans.yes ? "in" : "no", verb: actor === KEN ? "asks about" : "proposed",
      status: !ans ? "Waits for you" : said(ans.yes, ans.at), card: ans ? undefined : card,
    });
  }

  // due: what was overdue when you came, and today's slots. A tick keeps its item, with a check.
  for (const t of a.tasks) {
    const done = t.id in a.session.ticks;
    const actor = ownerOf(t);
    if (t.lane === "overdue" && t.deadline) {
      const d = parseLocal(t.deadline);
      add({
        key: `d${t.id}`, lane: "due", m: d, actor, label: t.text, entry: t.text, icon: "commitment",
        st: done ? "in" : "late", verb: "overdue",
        status: done ? "Marked done" : `Overdue since ${dayKey(d) === dayKey(a.now) ? hm(d) : dayLabel(d, a.now)}`,
        task: done ? undefined : t,
      });
    } else if (t.lane === "today" && (t.slot || t.deadline)) {
      const s = parseLocal(t.slot?.start ?? t.deadline!);   // when you work on it, else by when
      const timed = !!t.slot || !dateOnly(t.deadline!);   // a date alone: due all day
      add({
        key: `d${t.id}`, lane: "due", m: s, actor, label: s > a.now ? hm(s) : t.text,   // later today: the time is what fits the gutter
        entry: t.text, icon: "commitment",
        st: done ? "in" : "due", verb: "due today",
        status: done ? "Marked done" : timed ? `Due today, ${t.slot ? "slot" : "by"} ${hm(s)}` : "Due today",
        task: done ? undefined : t,
      });
    }
  }
  for (const t of a.tasks) {
    if (t.id in a.session.ticks) {
      add({
        key: `t${t.id}`, lane: "you", m: Math.min(a.session.ticks[t.id]!, a.now), actor: YOU, label: t.text,
        entry: t.text, icon: "commitment", st: "in",
        verb: "marked done", status: "By you",
      });
    }
  }

  // lanes: Ken, the agents by name, unknown, You (always), Due
  const by = new Map<string, Item[]>();
  for (const it of items) by.set(it.lane, [...(by.get(it.lane) ?? []), it]);
  const agents = [...by.keys()].filter((k) => k.startsWith("agent:")).sort();
  const order = ["ken", ...agents, "unknown", "you", "due"];
  return order
    .filter((k) => k === "you" || by.has(k))
    .map((k) => {
      const its = (by.get(k) ?? []).sort((x, y) => x.m - y.m);
      return { key: k, actor: k === "due" ? null : k === "you" ? YOU : its[0]!.actor, items: its };
    });
}

// ── the axis: from when you left to now. A gap longer than QUIET folds into a narrow band; a gutter on
// each side holds what came before you left and what comes later today. Sizes in px. ──
export const LBL = 96; // the lane label column
export const GUT = 96; // each gutter
export const QUIET = 90 * 60_000;
const BAND = 28;
const PAD = 20;

export interface Axis {
  ax0: number;
  x: (m: number) => number;
  xNow: number;
  bands: { x: number; w: number; ms: number }[];
  starts: { x: number; m: number; first: boolean }[]; // where each busy stretch starts
}

/** The x of each time on a track `w` px wide, or null when the track is too narrow for lanes. */
export function axis(times: number[], since: number, now: number, w: number): Axis | null {
  const ax0 = GUT + 12;
  const axW = w - ax0 - (GUT + 12);
  if (axW < 400) return null;
  const pts = [...new Set([since, now, ...times.filter((m) => m >= since && m <= now)])].sort((p, q) => p - q);
  const cl = [{ a: pts[0]!, b: pts[0]!, x: 0, pl: 0, pr: 0 }];
  const gaps: { a: number; b: number; x: number }[] = [];
  for (const p of pts.slice(1)) {
    const c = cl[cl.length - 1]!;
    if (p - c.b > QUIET) {
      gaps.push({ a: c.b, b: p, x: 0 });
      cl.push({ a: p, b: p, x: 0, pl: 0, pr: 0 });
    } else c.b = p;
  }
  let fixed = gaps.length * BAND;
  let span = 0;
  cl.forEach((c, j) => {
    c.pl = j ? PAD : 0;
    c.pr = j === cl.length - 1 ? 0 : !j && c.a === c.b ? 44 : PAD;
    fixed += c.pl + c.pr;
    span += c.b - c.a;
  });
  const free = Math.max(0, axW - fixed);
  const k = span ? free / span : 0;
  const bw = BAND + (span || !gaps.length ? 0 : free / gaps.length);
  let x = 0;
  cl.forEach((c, j) => {
    c.x = x;
    x += c.pl + (c.b - c.a) * k + c.pr;
    if (gaps[j]) {
      gaps[j].x = x;
      x += bw;
    }
  });
  const X = (m: number) => {
    const c = cl.find((c) => m >= c.a && m <= c.b);
    return c ? ax0 + c.x + c.pl + (m - c.a) * k : m < since ? ax0 : ax0 + axW;
  };
  return {
    ax0, x: X, xNow: X(now),
    bands: gaps.map((g) => ({ x: ax0 + g.x, w: bw, ms: g.b - g.a })),
    starts: cl.map((c, j) => ({ x: X(c.a), m: c.a, first: j === 0 })),
  };
}

/** A chip on a lane: one item, or items that would touch, joined ("Card API" +1). Its face sits on its
 *  time (`at`); near the end it is drawn leftwards. A lane packs its chips into up to 2 rows (yours: 1). */
export interface Chip {
  at: number;
  right: boolean;
  w: number; // estimated, for the touch test
  gut: boolean;
  row: number;
  st: St;
  items: Item[];
}

const RANK: St[] = ["wait", "late", "due", "in", "no"];
// the width never depends on the state (a check is always counted), so an answer never re-packs a lane
const width = (label: string, more: number, gut: boolean) =>
  Math.min(gut ? GUT : 248, 62 + label.length * 6.4 + (more ? 12 + String(more).length * 7 : 0));

export function chips(items: Item[], ax: Axis, w: number, rows = 2): Chip[] {
  const span = (c: Chip) => {
    const l = c.right ? c.at + 15 - c.w : c.at - 15;
    return [l, l + c.w] as const;
  };
  const place = (c: Chip): Chip => ({ ...c, right: !c.gut && c.at - 15 + c.w > w });
  const touch = (c: Chip, prev: Chip | undefined) => !!prev && span(c)[0] < span(prev)[1] + 8;
  const lines: Chip[][] = Array.from({ length: rows }, () => []);
  // grow the chip at `i` of a line by `more`; if it now flips leftwards onto the chip before it, join that too
  const join = (line: Chip[], i: number, more: Item[]) => {
    const old = line[i]!;
    const its = [...old.items, ...more];
    const c = place({ ...old, items: its, st: RANK.find((s) => its.some((x) => x.st === s))!, w: width(its[0]!.label, its.length - 1, old.gut) });
    line[i] = c;
    if (touch(c, line[i - 1])) {
      line.splice(i, 1);
      join(line, i - 1, c.items);
    }
  };
  for (const it of items) {
    const gut = it.zone !== "axis";
    const at = it.zone === "before" ? 15 : it.zone === "later" ? w - GUT + 15 : ax.x(it.m);
    const c = place({ at, right: false, w: width(it.label, 0, gut), gut, row: 0, st: it.st, items: [it] });
    const free = lines.find((l) => !touch(c, l[l.length - 1]));
    if (free) free.push(c);
    else {
      // no row has room: join the latest chip, the one nearest in time
      const line = lines.reduce((b, l) => (l[l.length - 1]!.at > b[b.length - 1]!.at ? l : b));
      join(line, line.length - 1, [it]);
    }
  }
  return lines.flatMap((l, row) => l.map((c) => ({ ...c, row })));
}
