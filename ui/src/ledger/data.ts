// The Ledger's reads and its light writes, over the same MCP tools as every agent. Pure helpers too: the
// kinds, a closed commitment's lane, who changed a row, who read an entry.
import { type Commitment, type Evidence, type Lane, type Outcome, callTool } from "../api";
import { YOU, actorOf } from "../home/model";
import type { Actor, IconName } from "../parts";
import { DAY, dayKey, dayLabel, hm, parseLocal } from "../time";

/** A row of `world`: its id, name, note, when and who last changed it (who: null = hidden or unknown). */
export interface Row {
  id: string;
  name: string;
  note?: string;
  updated: string | null;
  who: string | null;
  by: "owner" | "agent" | "ken" | null;
  url?: string;
}
export interface Link { name: string; rel: string; text: string; url?: string }
export interface Entity extends Row {
  open?: number;
  late?: number;
  people: Link[];
  projects: Link[];
  assets: Link[];
}
/** A decision or a rule: what it affects, and a decision's owner (the person who decided). */
export interface Ruling extends Row {
  affects: { name: string; kind: string }[];
  owner?: string;
}
export interface World {
  projects: Entity[];
  people: Entity[];
  assets: Entity[];
  preferences: Ruling[];
  decisions: Ruling[];
  counts: Record<string, number>;
}

/** A commitment of `tasks(status=all)`: an open one has its lane; a closed one its status and when. */
export type Task = Omit<Commitment, "lane"> & {
  lane?: Lane;
  status: "open" | "done" | "dropped";
  completed?: string | null;
  created?: string;
  evidence?: Evidence[];
  depends_on?: { id: string; text: string; status: string }[];
};

/** Who read Ken: each caller, its world() reads (each lists every kind it may read) and the names it looked up. */
export interface Reader {
  who: string;
  reads: number;
  world: number;
  kinds: string[] | null;
  named?: Record<string, number>;
}

export interface Entry {
  known: boolean;
  name: string;
  kind?: string;
  note?: string;
  url?: string;
  updated?: string;
  evidence?: Evidence[];
  links?: { rel: string; name: string; kind: string; text: string }[];
  history?: { when: string | null; who: string | null; by: Row["by"]; what: string; detail?: string; card_id?: string; was?: string }[];
}

const mine = { source: "web UI", provenance: "user" };   // the owner's own edit: lands without a card

export const ledger = {
  world: () => callTool<World>("world"),
  tasks: () => callTool<{ tasks: Task[] }>("tasks", { status: "all" }),
  reads: (since: string) => callTool<{ since: string; agents: Reader[] }>("reads", { since }),
  entry: (name: string, kind: string) => callTool<Entry>("who_is", { name, kind }),
  reschedule: (task_id: string, deadline: string) => callTool<Outcome>("reschedule_task", { task_id, deadline, ...mine }),
  assign: (task_id: string, owner: string) => callTool<Outcome>("assign_task", { task_id, owner, ...mine }),
};

// ── the kinds: the URL segment, the namespace, the words ──
export interface Kind { seg: string; ns: string; label: string; one: string; icon: IconName }
export const KINDS: Kind[] = [
  { seg: "commitments", ns: "tasks", label: "Commitments", one: "commitment", icon: "commitment" },
  { seg: "projects", ns: "projects", label: "Projects", one: "project", icon: "project" },
  { seg: "people", ns: "people", label: "People", one: "person", icon: "person" },
  { seg: "decisions", ns: "decisions", label: "Decisions", one: "decision", icon: "decision" },
  { seg: "rules", ns: "preferences", label: "Rules", one: "rule", icon: "rule" },
];
// reached from a link, not from the switcher
const MORE: Kind[] = [
  { seg: "assets", ns: "assets", label: "Assets", one: "asset", icon: "asset" },
  { seg: "facts", ns: "facts", label: "Facts", one: "fact", icon: "rule" },
];
export const kindOf = (seg: string | undefined) => [...KINDS, ...MORE].find((k) => k.seg === seg);
/** The engine's noun ("preference") or namespace to a kind. */
export const kindOfNoun = (noun: string) =>
  [...KINDS, ...MORE].find((k) => k.ns === noun || k.one === noun || (k.ns === "preferences" && noun === "preference"));
export const entryPath = (k: Kind, key: string) => `/ledger/${k.seg}/${encodeURIComponent(key)}`;

// ── commitments ──
const lanes: [Lane, string][] = [["overdue", "Overdue"], ["today", "Today"], ["this week", "This week"], ["someday", "Later"]];
export const LANES = lanes;
export const RECENT = 7 * DAY;   // a closed commitment shows on the board for a week

/** The deadline lane, as the engine sets it for an open commitment; a closed one gets it from its deadline
 *  the same way. A date alone is due for its whole day. */
export function laneOf(t: Task, now: number): Lane {
  if (t.lane) return t.lane;
  if (!t.deadline) return "someday";
  const d = parseLocal(t.deadline);
  const end = t.deadline.length === 10 ? d + DAY : d;
  if (end < now) return "overdue";
  if (dayKey(d) === dayKey(now)) return "today";
  return d < now + 7 * DAY ? "this week" : "someday";
}

/** By when, in words: "Wed 2 Dec", or "Today · 18:00" when the deadline has a time. "" = none. */
export function dueLabel(t: Pick<Task, "deadline">, now: number): string {
  if (!t.deadline) return "";
  const d = parseLocal(t.deadline);
  return t.deadline.length > 10 && !t.deadline.endsWith("T00:00") ? `${dayLabel(d, now)} · ${hm(d)}` : dayLabel(d, now);
}

/** A commitment's owner as a face: an agent, a person, or you. */
export function ownerActor(t: Pick<Task, "owner" | "owner_type">): Actor {
  if (!t.owner) return YOU;
  return t.owner_type === "agent" ? { key: `agent:${t.owner}`, kind: "agent", name: t.owner } : person(t.owner);
}
export const person = (name: string): Actor => ({ key: `person:${name}`, kind: "person", name });

/** Who changed a row last, as a face. */
export const changer = (r: Pick<Row, "who" | "by">): Actor => actorOf(r.who, r.by);

/** The "Changed by" choices: you, each agent, Ken, as the rows hold them. */
export function changers(rows: Pick<Row, "who" | "by">[]): Actor[] {
  const seen = new Map<string, Actor>();
  for (const r of rows) if (r.by) seen.set(changer(r).key, changer(r));
  return [...seen.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
const rank = (a: Actor) => (a.kind === "you" ? 0 : a.kind === "agent" ? 1 : 2);

/** The agents that read an entry since the reads' start, with how many reads returned it: each world()
 *  read of a caller that may read its kind (a world read lists every rule and decision), plus each lookup
 *  of its name. Most first. */
export function readersOf(name: string, ns: string, readers: Reader[]): { who: string; n: number }[] {
  return readers
    .map((r) => ({ who: r.who, n: (r.kinds === null || r.kinds.includes(ns) ? r.world : 0) + (r.named?.[name.toLowerCase()] ?? 0) }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n || a.who.localeCompare(b.who));
}

/** The decisions and rules that affect a record. */
export function affecting(w: World | undefined, name: string, noun: string): Ruling[] {
  return [...(w?.decisions ?? []), ...(w?.preferences ?? [])].filter((r) => r.affects.some((a) => a.name === name && a.kind === noun));
}
