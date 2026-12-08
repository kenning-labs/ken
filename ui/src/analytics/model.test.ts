// The pure part of Analytics: the marks, the spans, the time axis and where each name goes.
import { describe, expect, it } from "vitest";
import type { Card, Change } from "../api";
import { MIN, isoLocal } from "../time";
import { YOU, axis, groups, marks, place, scale } from "./model";

const T0 = new Date(2026, 11, 7, 20, 0).getTime();
const at = (m: number) => isoLocal(T0 + m * MIN);
const ch = (m: number, more: Partial<Change>): Change => ({ entry: "x", kind: "people", change: "created", who: "writer", by: "agent", at: at(m), ...more });

describe("marks", () => {
  it("makes one mark for each change: a yes is its write, a no is a ring in the asker's lane, a card waits", () => {
    const cards = [{ card_id: "w1", kind: "people.ines", title: "New person", subject: "Ines", at: at(90), who: "scout" } as Card];
    const ms = marks([
      ch(10, { entry: "Tariq", card_id: "k1" }), ch(11, { change: "answered", who: "owner", by: "owner", card_id: "k1", answer: "yes", raised_by: "writer" }),
      ch(20, { entry: "post length", change: "answered", who: "owner", by: "owner", card_id: "k2", answer: "no", raised_by: "writer" }),
      ch(30, { entry: "Noor", who: "owner", by: "owner" }), ch(40, { entry: "digest", who: "writer" }),
    ], cards);
    expect(ms.map((m) => [m.lane, m.entry, m.ans])).toEqual([
      ["writer", "Tariq", "yes"], ["writer", "post length", "no"], [YOU, "Noor", "applied"], ["writer", "digest", "applied"], ["scout", "Ines", "wait"]]);
    expect(ms[0]!.aAt).toBe(T0 + 11 * MIN);          // answered at the yes
  });

  it("makes 3 or more changes close together one span; a card that waits stays its own mark", () => {
    const m = (min: number, ans: "yes" | "wait" = "yes") => ({ id: `m${min}`, lane: "a", at: T0 + min * MIN, ans, entry: "e", kind: "people", verb: "added" });
    const gs = groups([m(0), m(30), m(100), m(115, "wait"), m(300), m(310)]);
    expect(gs.map((g) => g.map((x) => x.id))).toEqual([["m0", "m30", "m100"], ["m300"], ["m310"], ["m115"]]);
  });
});

describe("the axis", () => {
  it("folds a quiet gap over 3 hours into one band, and keeps time in order", () => {
    const sc = scale([T0, T0 + 60 * MIN, T0 + 10 * 60 * MIN, T0 + 11 * 60 * MIN], 600);
    expect(sc.folds).toHaveLength(1);
    expect(Math.round(sc.folds[0]!.gap / 60_000)).toBe(9 * 60);
    const xs = [0, 60, 600, 660].map((m) => sc.x(T0 + m * MIN));
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(xs[3]!).toBeLessThanOrEqual(600);
    expect(xs[2]! - xs[1]!).toBeGreaterThanOrEqual(56);   // the band sits between them
  });

  it("puts a name that would touch another one on the next row, or flips it near the end", () => {
    const it = (x: number, w = 80) => ({ x, x2: x, w, w0: 8, wait: false });
    const { at: p, rows } = place([it(10), it(30), it(590)], 600);
    expect(p.map((x) => x.row)).toEqual([0, 1, 0]);
    expect(p[2]!.flip).toBe(true);
    expect(rows).toBe(2);
    expect(axis(100, [{ x: 0, t: "Mon 7 Dec", al: "s" }, { x: 10, t: "21:00" }]).map((l) => l.t)).toEqual(["Mon 7 Dec"]);
  });
});
