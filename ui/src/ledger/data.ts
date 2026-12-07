// The Ledger's reads and its light writes, over the same MCP tools as every agent. Pure helpers too: the
// kinds, a closed commitment's lane, who changed a row, who read an entry.
import { type Commitment, type Evidence, type Lane, type Outcome, callTool, ownerRoute } from "../api";
import { YOU, actorOf } from "../home/model";
import type { Actor, IconName } from "../parts";
import { DAY, dateOnly, dayKey, dayLabel, hm, parseLocal } from "../time";

/** A row of `world`: its id, name, note (a defined kind: its fields), when and who last changed it (who: null =
 *  hidden or unknown). */
export interface Row {
  id: string;
  name: string;
  note?: string;
  fields?: Record<string, string>;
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
/** One field of a kind an agent defined: a ref names a record of the kind `to`, as Ken keys it ("ideas.agents_forget"). */
export interface Field { type: "text" | "url" | "date" | "enum" | "ref"; required?: boolean; values?: string[]; to?: string }
/** A kind an agent defined (define_kind, a yes on its card): its fields in order, and its newest records. */
export interface DefinedKind { kind: string; one: string; description: string; fields: Record<string, Field>; rows: Row[] }
export interface World {
  projects: Entity[];
  people: Entity[];
  assets: Entity[];
  preferences: Ruling[];
  decisions: Ruling[];
  kinds?: DefinedKind[];
  counts: Record<string, number>;
}

/** A commitment of `tasks(status=all)`: an open one has its lane; a closed one its status and when. */
export type Task = Omit<Commitment, "lane"> & {
  lane?: Lane;
  who?: string | null;     // who changed it last (tasks with status=all), as on a world row
  by?: Row["by"];
  status: "open" | "done" | "dropped";
  completed?: string | null;
  created?: string;
  evidence?: Evidence[];
  depends_on?: { id: string; text: string; status: string }[];
};

/** Who read Ken: each caller, its reads, and each name it looked up, keyed as Ken keys a record. */
export interface Reader {
  who: string;
  reads: number;
  named?: Record<string, number>;
}

/** For each caller, each record it got in a list answer (world, tasks, find) and did not ask for by name:
 *  the record's id ("decisions.no_video") and how many answers held its whole text. */
export type Served = Record<string, Record<string, number>>;

/** What `readersOf` needs of an agent made with a token (a `Principal` of GET /tokens). Never a secret. */
export interface Agent {
  id: string;
  rights: string[];
  revoked: boolean;
  tokens: { id: string; revoked: boolean }[];
}

export interface Entry {
  known: boolean;
  name: string;
  kind?: string;
  note?: string;
  fields?: Record<string, string>;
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
  reads: (since: string) => callTool<{ since: string; agents: Reader[]; served?: Served }>("reads", { since }),
  entry: (name: string, kind: string) => callTool<Entry>("who_is", { name, kind }),
  reschedule: (task_id: string, deadline: string) => callTool<Outcome>("reschedule_task", { task_id, deadline, ...mine }),
  assign: (task_id: string, owner: string) => callTool<Outcome>("assign_task", { task_id, owner, ...mine }),
  /** Your own kind, new or changed: saved at once with no card (an owner-only route, as /tokens). A bad one throws
   *  the engine's reason. `new`: a kind that exists is refused, never changed. outcome: applied, collapsed, queued. */
  saveKind: (plural: string, body: { one: string; description: string; fields: Record<string, Field>; new?: true }) =>
    ownerRoute<{ kind: string; outcome: string }>("PUT", `/kinds/${encodeURIComponent(plural)}`, body),
};

// ── the kinds: the URL segment, the namespace, the words; a defined kind also has its definition ──
export interface Kind { seg: string; ns: string; label: string; one: string; icon: IconName; def?: DefinedKind }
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
/** A field's name as a label: "ref_tag" -> "Ref tag". */
export const fieldLabel = (f: string) => f[0]!.toUpperCase() + f.slice(1).replaceAll("_", " ");
/** The kinds agents defined, from `world`: the namespace is the URL segment ("x_posts" -> "X posts"). */
export const definedKinds = (w: World | undefined): Kind[] => (w?.kinds ?? []).map((d) => {
  const words = d.kind.replaceAll("_", " ");
  return { seg: d.kind, ns: d.kind, label: words[0]!.toUpperCase() + words.slice(1), one: d.one, icon: "ledger", def: d };
});
export const kindOf = (seg: string | undefined, w?: World) => [...KINDS, ...MORE, ...definedKinds(w)].find((k) => k.seg === seg);
/** The engine's noun ("preference") or namespace to a kind. */
export const kindOfNoun = (noun: string, w?: World) =>
  [...KINDS, ...MORE, ...definedKinds(w)].find((k) => k.ns === noun || k.one === noun || (k.ns === "preferences" && noun === "preference"));
export const entryPath = (k: Kind, key: string) => `/ledger/${k.seg}/${encodeURIComponent(key)}`;

// ── commitments ──
const lanes: [Lane, string][] = [["overdue", "Overdue"], ["today", "Today"], ["this week", "This week"], ["someday", "Later"]];
export const LANES = lanes;
export const RECENT = 7 * DAY;   // a closed commitment shows on the board for a week

/** A commitment's lane on the board. An open one: its deadline lane, as the engine sets it. A closed one is never
 *  overdue: it sits in the lane of the day it closed, today or this week (the board shows a week of them). */
export function laneOf(t: Task, now: number): Lane {
  if (t.status !== "open") return t.completed && dayKey(parseLocal(t.completed)) === dayKey(now) ? "today" : "this week";
  return t.lane ?? deadlineLane(t.deadline, now);
}

/** The lane of a deadline alone, as the engine sets it. A date alone is due for its whole day. */
export function deadlineLane(deadline: string | null | undefined, now: number): Lane {
  if (!deadline) return "someday";
  const d = parseLocal(deadline);
  const end = dateOnly(deadline) ? d + DAY : d;
  if (end < now) return "overdue";
  if (dayKey(d) === dayKey(now)) return "today";
  return d < now + 7 * DAY ? "this week" : "someday";
}

/** By when, in words: "Thu 3 Dec" for a date alone, "Today · 18:00" when the deadline has a time. "" = none. */
export function dueLabel(t: Pick<Task, "deadline">, now: number): string {
  if (!t.deadline) return "";
  const d = parseLocal(t.deadline);
  return dateOnly(t.deadline) ? dayLabel(d, now) : `${dayLabel(d, now)} · ${hm(d)}`;
}

/** A commitment's owner as a face: an agent, a person, or you. */
export function ownerActor(t: Pick<Task, "owner" | "owner_type">): Actor {
  if (!t.owner) return YOU;
  return t.owner_type === "agent" ? { key: `agent:${t.owner}`, kind: "agent", name: t.owner } : person(t.owner);
}
export const person = (name: string): Actor => ({ key: `person:${name}`, kind: "person", name });

/** Who changed a row last, as a face. */
type Changed = { who?: string | null; by?: Row["by"] };
export const changer = (r: Changed): Actor => actorOf(r.who, r.by);

/** The "Changed by" choices: you, each agent, Ken, as the rows hold them. */
export function changers(rows: Changed[]): Actor[] {
  const seen = new Map<string, Actor>();
  for (const r of rows) if (r.by) seen.set(changer(r).key, changer(r));
  return [...seen.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
const rank = (a: Actor) => (a.kind === "you" ? 0 : a.kind === "agent" ? 1 : 2);

/** A record's key as Ken makes it from a name: lowercase, every run of other characters one "_". */
export const keyOf = (name: string) => name.trim().toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, "_").replace(/^_+|_+$/g, "");

/** The agents that may read a kind (a live agent with `read` or `read:<kind>`), each with how many times it
 *  read this entry (`n`): looked it up by name, or got it in a list answer (`listed`, a part of `n`: an agent
 *  that calls only world() names no entry). Plus any other caller that did. Revoked: no live token. Most first. */
export function readersOf(key: string, ns: string, readers: Reader[], agents: Agent[], served: Served = {}): { who: string; n: number; listed: number; revoked: boolean }[] {
  const listed = (who: string) => served[who]?.[`${ns}.${key}`] ?? 0;
  const n = (who: string) => (readers.find((r) => r.who === who)?.named?.[key] ?? 0) + listed(who);
  const may = agents.filter((a) => !a.revoked && (a.rights.includes("read") || a.rights.includes(`read:${ns}`)));
  const out = may.map((a) => ({ who: a.id, n: n(a.id), listed: listed(a.id), revoked: !a.tokens.some((t) => !t.revoked) }));
  for (const r of readers) if (!may.some((a) => a.id === r.who) && n(r.who) > 0) out.push({ who: r.who, n: n(r.who), listed: listed(r.who), revoked: false });
  return out.sort((a, b) => b.n - a.n || a.who.localeCompare(b.who));
}

/** A decision's note in two parts: what was decided, and why (after "Why:"; "" when the note has none). */
export function splitWhy(note = ""): [string, string] {
  const m = /\s*\bWhy:\s*/i.exec(note);
  return m ? [note.slice(0, m.index).trim(), note.slice(m.index + m[0].length).trim()] : [note, ""];
}

/** The decisions and rules that affect a record. */
export function affecting(w: World | undefined, name: string, noun: string): Ruling[] {
  return [...(w?.decisions ?? []), ...(w?.preferences ?? [])].filter((r) => r.affects.some((a) => a.name === name && a.kind === noun));
}
