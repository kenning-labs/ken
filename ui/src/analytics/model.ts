// Analytics, the pure part: the marks on the lanes, the spans, the time axis with its folds, and where each name
// goes. Every count on the page comes from one list of marks, so the lede, the lanes and the tables agree.
import type { Card, Change } from "../api";
import { MIN, parseLocal } from "../time";

const HOUR = 60 * MIN;
/** The You lane's key: the owner's answers and the owner's own changes. */
export const YOU = "owner";

/** What became of a change: yes on its card, applied at once (the judge was sure: no card), no, or it waits. */
export type Ans = "yes" | "applied" | "no" | "wait";
export interface Mark {
  id: string;
  lane: string;     // an agent's name, "ken", YOU, or "unknown"
  at: number;       // when it was written; a card you said no to: when you said no (the engine keeps no ask time)
  aAt?: number;     // when you answered its card
  ans: Ans;
  entry: string;
  kind: string;     // the namespace: "tasks", "people", …
  verb: string;
  c?: Change;
}

const VERB: Record<string, string> = {
  created: "added", updated: "updated", done: "marked done", dropped: "dropped", rescheduled: "moved the deadline of",
  assigned: "assigned", linked: "linked", unlinked: "unlinked", forgotten: "forgot",
};
const laneOf = (c: Pick<Change, "who" | "by">) =>
  c.by === "owner" || c.who === "owner" ? YOU : c.by === "ken" || c.who === "ken" ? "ken" : c.who ?? "unknown";

/** One mark for each change: a write (a yes on its card is that write, answered at the yes), a card answered with
 *  no write in the list (no, or a yes that wrote nothing listed), and a card that waits. Oldest first. */
export function marks(changes: Change[], cards: Card[]): Mark[] {
  const answer = new Map(changes.filter((c) => c.change === "answered" && c.card_id).map((c) => [c.card_id!, c]));
  const wrote = new Set(changes.filter((c) => c.change !== "answered" && c.card_id).map((c) => c.card_id));
  const out: Mark[] = [];
  changes.forEach((c, i) => {
    const base = { id: `c${i}`, at: parseLocal(c.at), entry: c.entry, kind: c.kind, c };
    if (c.change !== "answered") {
      const a = c.card_id ? answer.get(c.card_id) : undefined;
      out.push({ ...base, lane: laneOf(c), aAt: a && parseLocal(a.at), ans: c.card_id ? "yes" : "applied", verb: VERB[c.change] ?? c.change });
    } else if (!wrote.has(c.card_id)) {
      out.push({ ...base, lane: c.raised_by ?? "unknown", aAt: base.at, ans: c.answer === "yes" ? "yes" : "no", verb: "proposed" });
    }
  });
  for (const k of cards) {
    out.push({ id: k.card_id, lane: k.who ?? "unknown", at: k.at ? parseLocal(k.at) : Date.now(), ans: "wait",
      entry: k.subject || k.title, kind: k.kind.split(".")[0]!, verb: "proposed" });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** 3 or more changes of one lane (not the ones that wait) with gaps of at most 90 minutes: one span. Oldest first. */
export function groups(ms: Mark[], gap = 90 * MIN): Mark[][] {
  const out: Mark[][] = [];
  let run: Mark[] = [];
  const flush = () => {
    if (run.length >= 3) out.push(run);
    else run.forEach((m) => out.push([m]));
    run = [];
  };
  for (const m of ms.filter((x) => x.ans !== "wait")) {
    if (run.length && m.at - run[run.length - 1]!.at > gap) flush();
    run.push(m);
  }
  flush();
  return [...out, ...ms.filter((x) => x.ans === "wait").map((m) => [m])];
}

export interface Scale { x: (t: number) => number; segs: { lo: number; hi: number; o: number }[]; folds: { x: number; w: number; gap: number }[] }

/** The time axis over W px: from the first time to the last; a quiet gap over 3 h folds into a band of 56 px. */
export function scale(times: number[], W: number, fold = 56): Scale {
  const ts = [...new Set(times)].sort((a, b) => a - b);
  const pad = 20 * MIN;
  const segs: { lo: number; hi: number; o: number; next?: number }[] = [];
  let lo = ts[0]! - pad;
  let last = ts[0]!;
  for (const t of ts.slice(1)) {
    if (t - last > 3 * HOUR) {
      segs.push({ lo, hi: last + pad, o: 0, next: t });
      lo = t - pad;
    }
    last = t;
  }
  segs.push({ lo, hi: last + 6 * MIN, o: 0 });
  const k = Math.max(1e-9, (W - fold * (segs.length - 1)) / segs.reduce((m, g) => m + g.hi - g.lo, 0));
  const folds: Scale["folds"] = [];
  let o = 0;
  segs.forEach((g) => {
    g.o = o;
    o += (g.hi - g.lo) * k;
    if (g.next !== undefined) {
      folds.push({ x: o, w: fold, gap: g.next - (g.hi - pad) });
      o += fold;
    }
  });
  const x = (t: number) => {
    const g = segs.find((s) => t <= s.hi) ?? segs[segs.length - 1]!;
    return +(g.o + Math.max(0, Math.min(t, g.hi) - g.lo) * k).toFixed(1);
  };
  return { x, segs, folds };
}

/** A label's width on screen, from its letters (12 px Inter, about 6.4 px a letter). */
export const textW = (s: string) => s.length * 6.4;

/** Where each mark's name goes: right of its dot, else left of it, in row 0, 1 or 2; a name that fits nowhere hides
 *  (the mark's title keeps it). `w`: the mark's width with its name, `w0` without. Waits are placed first. */
export function place(items: { x: number; x2: number; w: number; w0: number; wait: boolean }[], W: number) {
  const rows: [number, number][][] = [[], [], []];
  const free = (r: number, a: number, b: number) => a >= -2 && b <= W + 2 && !rows[r]!.some(([p, q]) => a < q + 8 && b > p - 8);
  const order = items.map((_, i) => i).sort((i, j) => Number(items[j]!.wait) - Number(items[i]!.wait) || items[i]!.x - items[j]!.x);
  const out = items.map(() => ({ row: 0, flip: false, label: false }));
  for (const i of order) {
    const m = items[i]!;
    let got: { row: number; flip: boolean; label: boolean; a: number; b: number } | null = null;
    for (const label of [true, false]) {
      const w = label ? m.w : m.w0;
      for (let r = 0; r < 3 && !got; r++) {
        for (const [a, b, flip] of [[m.x - 4, m.x - 4 + w, false], [m.x2 + 4 - w, m.x2 + 4, true]] as const) {
          if (!got && free(r, a, b)) got = { row: r, flip, label, a, b };
        }
      }
      if (got) break;
    }
    got ??= { row: 0, flip: false, label: false, a: m.x - 4, b: m.x + 4 };
    rows[got.row]!.push([got.a, got.b]);
    out[i] = { row: got.row, flip: got.flip, label: got.label };
  }
  return { at: out, rows: rows[2]!.length ? 3 : rows[1]!.length ? 2 : 1 };
}

/** The axis labels that fit: in the order given (most wanted first), none touching another. */
export function axis(W: number, list: { x: number; t: string; al?: "s" | "c" | "e"; now?: boolean }[]) {
  const kept: (typeof list[number] & { a: number; b: number })[] = [];
  for (const l of list) {
    const w = textW(l.t) + 4;
    const a = l.al === "s" ? l.x : l.al === "e" ? l.x - w : l.x - w / 2;
    const b = a + w;
    if (a < -2 || b > W + 2 || kept.some((o) => a < o.b + 4 && b > o.a - 4)) continue;
    kept.push({ ...l, a, b });
  }
  return kept;
}
