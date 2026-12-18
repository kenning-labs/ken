// The pure part of the Office: what each agent's body shows, and where it sits.
import { describe, expect, it } from "vitest";
import type { Principal } from "../api";
import { MIN } from "../time";
import { type Seat, cornerOf, demo, frame, office } from "./model";

const NOW = new Date(2026, 11, 17, 12, 0).getTime();
const SEATS: Seat[] = [{ id: "creator", kind: "creator" }, { id: "coder", kind: "coder" }, { id: "notes", kind: "notes" },
  ...[1, 2, 3, 4, 5].map((n): Seat => ({ id: `desk${n}`, kind: "desk" }))];
const agent = (id: string, ago: number | null, more: Partial<Principal> = {}): Principal => ({
  id, rights: [], revoked: false, platform: null, created_at: 0, revoked_at: null,
  tokens: [{ id: "t", revoked: false, last_used_at: ago === null ? null : NOW - ago * MIN }], ...more,
});

describe("office", () => {
  it("shows each agent's state by the first rule that matches, and leaves out a revoked one", () => {
    const o = office([
      agent("gone", 1, { revoked: true }), agent("no-token", 1, { tokens: [{ id: "t", revoked: true, last_used_at: NOW }] }),
      agent("resting", 1, { paused: true }), agent("asker", 1), agent("busy", 15), agent("quiet", 30), agent("sleepy", 121),
      agent("new", null),
    ], [{ who: "asker" }, { who: "asker" }, { who: null }], SEATS, NOW);
    expect(o.agents.map((a) => [a.name, a.doing, a.slot])).toEqual([
      ["resting", "away", 2], ["asker", "waiting", 3], ["busy", "working", 4], ["quiet", "idle", 5], ["sleepy", "dozing", 6],
      ["new", "dozing", 7]]);
    expect(o.agents[1]!.cards).toBe(2);
    expect(o.cards).toBe(3);   // the tray: every open card, also one no agent raised
  });

  it("gives the first agent of a kind its corner and the rest desks; past 8 seats, the screen", () => {
    const names = ["head-of-content", "x-poster", "builder", "notes", "codex", "a", "b", "c", "d", "e"];
    const o = office(names.map((n) => agent(n, 1)), [], SEATS, NOW);
    expect(o.agents.map((a) => [a.name, a.seat])).toEqual([
      ["head-of-content", "creator"], ["x-poster", "desk1"], ["builder", "coder"], ["notes", "notes"], ["codex", "desk2"],
      ["a", "desk3"], ["b", "desk4"], ["c", "desk5"]]);
    expect(o.remote.map((a) => [a.name, a.seat])).toEqual([["d", null], ["e", null]]);
  });

  it("puts an agent in a free corner when the desks are full", () => {
    const o = office(["a", "b", "c", "d", "e", "f", "g"].map((n) => agent(n, 1)), [], SEATS, NOW);
    expect(o.agents.map((a) => a.seat)).toEqual(["desk1", "desk2", "desk3", "desk4", "desk5", "creator", "coder"]);
  });

  it("finds a corner from a word in the name, not from a letter inside one", () => {
    expect(["social-bot", "my_posts", "x", "dev", "engineer", "idea-jar", "xavier", "nexus", "redeveloper"].map(cornerOf))
      .toEqual(["creator", "creator", "creator", "coder", "coder", "notes", "desk", "desk", "desk"]);
  });
});

describe("demo", () => {
  it("takes each invented agent through every state", () => {
    const seen = new Map<string, Set<string>>();
    for (let tick = 0; tick < 15; tick++) {
      const { principals, cards } = demo(tick, NOW);
      for (const a of office(principals, cards, SEATS, NOW).agents.concat(office(principals, cards, SEATS, NOW).remote)) {
        seen.set(a.name, (seen.get(a.name) ?? new Set()).add(a.doing));
      }
    }
    expect(seen.size).toBe(10);
    for (const states of seen.values()) expect([...states].sort()).toEqual(["away", "dozing", "idle", "waiting", "working"]);
  });
});

describe("frame", () => {
  const near = (v: object) => Object.fromEntries(Object.entries(v).map(([k, n]) => [k, Math.round(n as number)]));
  it("shows the whole backplate at zoom 1, centred in a box of any shape", () => {
    expect(near(frame(1600, 1000, 3840, 2400, 1, 0, 0))).toEqual({ x: 0, y: 0, w: 3840, h: 2400, z: 1 });
    expect(near(frame(1000, 1000, 3840, 2400, 1, 9999, 9999))).toEqual({ x: 0, y: -720, w: 3840, h: 3840, z: 1 });   // a square box: page above and below
    expect(near(frame(390, 700, 3840, 2400, 1, 0, 0))).toMatchObject({ x: 0, w: 3840 });                        // a phone: the whole room too
  });
  it("zooms from 1 to 2 only, and never leaves the room", () => {
    expect(frame(1600, 1000, 3840, 2400, 5, 1920, 1200)).toMatchObject({ z: 2, w: 1920, h: 1200, x: 960, y: 600 });
    expect(frame(1600, 1000, 3840, 2400, 0.2, 0, 0).z).toBe(1);
    expect(frame(1600, 1000, 3840, 2400, 2, 0, 0)).toMatchObject({ x: 0, y: 0 });               // the top left corner
    expect(frame(1600, 1000, 3840, 2400, 2, 9e9, 9e9)).toMatchObject({ x: 1920, y: 1200 });    // the bottom right one
    expect(frame(1000, 1000, 3840, 2400, 1.25, 1920, 0)).toMatchObject({ y: -336 });            // still taller than the room: centred
  });
});
