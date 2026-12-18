// The Office: where each agent is and what its body shows, from the tokens list and the open cards. Code only, no
// model call. The scene (scene.ts) draws what `office` returns.
import type { Card, Principal } from "../api";
import { lastUsed, status } from "../pages/Agents";
import { MIN } from "../time";

/** What an agent's body shows. away: paused (its chair turned out, a sign on its desk); waiting: a card of its waits
 *  for you (it stands at Ken's counter); working: a call in the last 15 minutes; dozing: no call for 2 hours, or never;
 *  idle: the rest. */
export type Doing = "away" | "waiting" | "working" | "dozing" | "idle";
export type SeatKind = "creator" | "coder" | "notes" | "desk";
export interface Seat { id: string; kind: SeatKind }
/** slot: the agent's place in the tokens list, which gives its colour everywhere in the UI. seat: null on the screen. */
export interface Agent { name: string; slot: number; doing: Doing; seat: string | null; cards: number }
/** agents: the ones in the room, in the order of their slots. remote: the ones past the room's seats, on the screen.
 *  cards: all the open cards (the tray). */
export interface Office { agents: Agent[]; remote: Agent[]; cards: number }

export function doing(p: Principal, cards: number, now: number): Doing {
  if (p.paused) return "away";
  if (cards > 0) return "waiting";
  const last = lastUsed(p);
  if (last && now - last <= 15 * MIN) return "working";
  if (!last || now - last > 120 * MIN) return "dozing";
  return "idle";
}

// an agent's corner, from a word at the start of a part of its name ("head-of-content", "x-poster", "builder")
const CORNERS: [SeatKind, RegExp][] = [
  ["creator", /(^|[^a-z])(content|post|social|x(?![a-z]))/],
  ["coder", /(^|[^a-z])(build|code|dev|eng)/],
  ["notes", /(^|[^a-z])(note|idea)/],
];
export const cornerOf = (name: string): SeatKind => CORNERS.find(([, re]) => re.test(name.toLowerCase()))?.[0] ?? "desk";

/** The office now. A revoked agent, or one with no live token, is not in it. The first agent of a kind gets its corner;
 *  the others get the next free desk, then a free corner when the desks are full. Past the seats, the screen. */
export function office(principals: Principal[], cards: Pick<Card, "who">[], seats: Seat[], now: number): Office {
  const open = (name: string) => cards.filter((c) => c.who === name).length;
  const all: Agent[] = principals.flatMap((p, slot) => {
    const s = status(p);
    if (s === "revoked" || s === "no live token") return [];
    return [{ name: p.id, slot, doing: doing(p, open(p.id), now), seat: null, cards: open(p.id) }];
  });
  const room = all.slice(0, seats.length);
  const free = new Set(seats.map((s) => s.id));
  const take = (a: Agent, fits: (s: Seat) => boolean) => {
    const s = seats.find((x) => free.has(x.id) && fits(x));
    if (s) {
      a.seat = s.id;
      free.delete(s.id);
    }
  };
  for (const a of room) {
    const kind = cornerOf(a.name);
    if (kind !== "desk") take(a, (s) => s.kind === kind);
  }
  for (const a of room) if (!a.seat) take(a, (s) => s.kind === "desk");
  for (const a of room) if (!a.seat) take(a, () => true);
  return { agents: room, remote: all.slice(seats.length), cards: cards.length };
}

// ── ?demo: invented agents, each one in its next state every few seconds, at its own time ──
const DEMO = ["post-writer", "site-builder", "idea-jar", "inbox-sorter", "trip-planner", "invoice-clerk", "research-owl",
  "release-bot", "translator", "support-desk"];
const CYCLE: Doing[] = ["working", "waiting", "idle", "dozing", "working", "away"];   // a wake, a pause, a return
const AGO: Record<Doing, number> = { working: 2, waiting: 2, idle: 40, dozing: 300, away: 2 };

/** The demo's agents and cards at a tick (one tick: 2 s). An agent changes every 3 ticks. */
export function demo(tick: number, now: number): { principals: Principal[]; cards: Pick<Card, "who">[] } {
  const cards: Pick<Card, "who">[] = [];
  const principals = DEMO.map((id, i): Principal => {
    const d = CYCLE[(Math.floor((tick + i) / 3) + i) % CYCLE.length]!;
    if (d === "waiting") for (let k = 0; k <= i % 3; k++) cards.push({ who: id });
    return { id, rights: [], revoked: false, platform: null, created_at: 0, revoked_at: null, paused: d === "away",
      tokens: [{ id: "t", revoked: false, last_used_at: now - AGO[d] * MIN }] };
  });
  return { principals, cards };
}

// ── the view: which rectangle of the backplate (in its pixels) the box shows ──
export const ZOOM = { min: 1, max: 2 };
export type View = { x: number; y: number; w: number; h: number; z: number };
/** For a box of bw × bh css px and a backplate of W × H px: at zoom 1 the whole backplate, contained and centred
 *  (the rest is the page around it); up to zoom 2 around (cx, cy), never past the backplate's edges. */
export function frame(bw: number, bh: number, W: number, H: number, zoom: number, cx: number, cy: number): View {
  const z = Math.min(ZOOM.max, Math.max(ZOOM.min, zoom));
  const s = Math.max(W / bw, H / bh) / z;   // backplate px per css px
  const w = bw * s, h = bh * s;
  const x = w >= W ? (W - w) / 2 : Math.min(Math.max(cx - w / 2, 0), W - w);
  const y = h >= H ? (H - h) / 2 : Math.min(Math.max(cy - h / 2, 0), H - h);
  return { x, y, w, h, z };
}
