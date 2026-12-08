// The message types Ask can show, as ask.CONTRACTS fills them, in the look of the Ask prototype (v2): an answer is
// text on the ground with hairlines, no box. Only a choice waits for you, so only a choice is a surface. An entity
// name is underlined text that opens the peek (rule 25); a long list shows its first rows, then "Show all", which
// opens the whole list in the peek, never in place (rule 24). Text is the fallback.
import { createContext, type CSSProperties, type ReactNode, useContext } from "react";
import { Face, Icon, type IconName } from "../parts";
import { actorOf } from "../home/model";
import { kindOfNoun, ownerActor } from "../ledger/data";
import { PeekLinks } from "../ledger/shared";
import { dayLabel, hm, parseLocal, shortDate } from "../time";
import type { ChangeRow, Ref, Row } from "./client";

// ── the peek: what a click on a name opens ──
export interface ListRow {
  ref: Ref;
  sub?: string;
  late?: boolean;
}
export type View =
  | { k: "ref"; ref: Ref }
  | { k: "list"; kicker: string; title: string; rows: ListRow[] }
  | { k: "text"; kicker: string; title: string; paras: string[] };

export const PeekCtx = createContext<{ open: (v: View) => void; now: number }>({ open: () => {}, now: 0 });

// ── small glyphs this screen adds to the shared icons ──
const GLYPH = {
  thumb: "M5 7.5v6H2.5v-6zM5 7.5 7.6 2.6c.9 0 1.6.8 1.4 1.7L8.6 6.5h3.6a1.3 1.3 0 0 1 1.3 1.5l-.8 4.4a1.3 1.3 0 0 1-1.3 1.1H5",
  send: "M8 13V3M3.5 7.5 8 3l4.5 4.5",
  back: "M10 4 6 8l4 4",
  down: "M4 6l4 4 4-4",
};
export function Glyph({ name }: { name: keyof typeof GLYPH }) {
  return (
    <svg className="si" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={GLYPH[name]} />
    </svg>
  );
}

// ── words ──
const KIND: Record<string, [string, IconName]> = {
  commitment: ["Commitment", "commitment"], tasks: ["Commitment", "commitment"],
  person: ["Person", "person"], people: ["Person", "person"],
  project: ["Project", "project"], projects: ["Project", "project"],
  asset: ["Asset", "asset"], assets: ["Asset", "asset"],
  preference: ["Rule", "rule"], preferences: ["Rule", "rule"],
  fact: ["Fact", "rule"], facts: ["Fact", "rule"], note: ["Note", "rule"], patterns: ["Note", "rule"],
  events: ["Event", "chat"], event: ["Event", "chat"],
};
export const kindOf = (k: string | null | undefined): [string, IconName] =>
  KIND[k ?? ""] ?? [k ? k.charAt(0).toUpperCase() + k.slice(1) : "Entry", "plus"];
export const isTask = (r: Ref) => r.kind === "commitment" || r.kind === "tasks";

export const TYPE: Record<string, string> = {
  text: "Text", entry: "Entry card", person: "Person card", table: "Table", chart: "Small chart",
  timeline: "Mini timeline", diff: "Before and after", group: "Grouped list", progress: "Progress",
  choice: "Choice", none: "No answer",
};
const VERB: Record<string, string> = {
  created: "added", updated: "changed", done: "marked done", dropped: "dropped", rescheduled: "moved",
  assigned: "assigned", linked: "linked", unlinked: "unlinked", forgotten: "forgot", answered: "answered",
};
const LANE: Record<string, string> = { overdue: "Overdue", today: "Today", "this week": "This week", someday: "Later" };
const SEARCHED: Record<string, string[]> = {
  find: ["commitments", "events", "people", "projects", "rules"], who_is: ["people", "projects"],
  tasks: ["commitments"], events: ["events"], changes: ["changes"],
};
const plural = (n: number, w: string, ws = `${w}s`) => `${n} ${n === 1 ? w : ws}`;
const whoName = (who: string | null | undefined) => (who === "owner" ? "you" : who ?? "");

/** "Today", "Overdue · Tue 1 Dec", "Fri 4 Dec 17:00", "no date", "Done". */
function due(r: Row, now: number): { text: string; late: boolean } {
  if (r.status === "done") return { text: "Done", late: false };
  if (!r.deadline) return { text: "no date", late: false };
  const m = parseLocal(r.deadline);
  const late = r.lane === "overdue";
  const at = r.deadline.length > 10 && !r.deadline.endsWith("T00:00") ? ` ${hm(m)}` : "";
  return { text: late ? `Overdue · ${dayLabel(m, now)}` : `${dayLabel(m, now)}${at}`, late };
}
/** A time in a row: today's clock, else the day. */
const when = (at: string | null | undefined, now: number) => {
  if (!at) return "";
  const m = parseLocal(at);
  return dayLabel(m, now) === "Today" ? hm(m) : shortDate(m);
};

// ── names that open the peek ──
export function Pk({ r, label }: { r: Ref; label?: string }) {
  const { open } = useContext(PeekCtx);
  const entry = useContext(PeekLinks);
  const k = kindOfNoun(r.kind);
  const key = isTask(r) ? r.id : r.name;
  return (
    <button type="button" className="pk" aria-haspopup="dialog"
      onClick={(e) => (entry && k && key ? entry.open(k, key, e.currentTarget) : open({ k: "ref", ref: r }))}>
      {label ?? r.name}
    </button>
  );
}

/** "a, b and c", the first `max` dotted; the rest as "N more", which opens them all in the peek. */
export function Refs({ refs, max = 3, title }: { refs: Ref[]; max?: number; title: string }) {
  const { open } = useContext(PeekCtx);
  const shown = refs.length > max ? refs.slice(0, max) : refs;
  const rest = refs.length - shown.length;
  return (
    <>
      {shown.map((r, i) => (
        <span key={`${r.kind}:${r.id ?? r.name}`}>
          {i > 0 && (i === shown.length - 1 && !rest ? " and " : ", ")}
          <Pk r={r} />
        </span>
      ))}
      {rest > 0 && (
        <>
          {" and "}
          <button type="button" className="pk" aria-haspopup="dialog"
            onClick={() => open({ k: "list", kicker: title, title: plural(refs.length, "entry", "entries"), rows: refs.map((ref) => ({ ref, sub: kindOf(ref.kind)[0] })) })}>
            {rest} more
          </button>
        </>
      )}
    </>
  );
}

function ShowAll({ view, n }: { view: View; n: number }) {
  const { open } = useContext(PeekCtx);
  return (
    <button type="button" className="lnk mshow" aria-haspopup="dialog" onClick={() => open(view)}>
      Show all {n}
    </button>
  );
}

const rowsView = (title: string, rows: Row[], now: number): View => ({
  k: "list", kicker: title, title: plural(rows.length, "commitment"),
  rows: rows.map((r) => ({ ref: r, sub: `${r.owner ?? "You"} · ${due(r, now).text}`, late: due(r, now).late })),
});

// ── the elements ──
interface EntryData { kind: string; name: string; note?: string | null; links?: Ref[]; updated?: string | null; by?: string | null }
interface PersonData { name: string; note?: string | null; links?: Ref[]; commitments?: Row[] }
interface TableData { of: "commitments" | "changes"; rows: (Row | ChangeRow)[] }
interface ChartData { unit: string; points: { day: string; n: number }[] }
interface TimelineData { events: { what: string; when: string | null; who?: string | null }[] }
interface DiffData { kind: string; name: string; field: string; was: string; now: string | null; who?: string | null; when?: string | null; why?: string | null }
interface GroupData { by: "owner" | "project" | "lane"; groups: { key: string | null; rows: Row[] }[] }
interface ProgressData { project: Ref; done: number; open: number; overdue: number; next: Row | null }
export interface ChoiceData { options: { name: string; kind?: string | null; owner?: string | null; owner_type?: "person" | "agent" | null; deadline?: string | null }[] }
interface NoneData { searched: string[]; closest: { name: string }[] }

function Entry({ d }: { d: EntryData }) {
  const { now } = useContext(PeekCtx);
  const links = d.links ?? [];
  return (
    <div className="obj">
      <p className="meta">{[kindOf(d.kind)[0], d.by && whoName(d.by), d.updated && when(d.updated, now)].filter(Boolean).join(" · ")}</p>
      <b className="en">{d.name}</b>
      {d.note && <p className="dim">{d.note}</p>}
      {links.length > 0 && <p className="meta">Links: <Refs refs={links} title={d.name} /></p>}
    </div>
  );
}

function Person({ d }: { d: PersonData }) {
  const { now } = useContext(PeekCtx);
  const cs = [...(d.commitments ?? [])].sort((a, b) =>
    Number(due(b, now).late) - Number(due(a, now).late) || (a.deadline ?? "9").localeCompare(b.deadline ?? "9"));
  const links = d.links ?? [];
  return (
    <div className="obj">
      <div className="gh">
        <Face actor={{ key: `person:${d.name}`, kind: "person", name: d.name }} size={32} />
        <span><b>{d.name}</b>{d.note && <span className="dim">{d.note}</span>}</span>
      </div>
      {(links.length > 0 || cs.length > 0) && (
        <dl className="kv">
          {links.length > 0 && <><dt>Links</dt><dd><Refs refs={links} title={d.name} /></dd></>}
          {cs.length > 0 && (
            <>
              <dt>Owns</dt>
              <dd>
                <ul className="pl">
                  {cs.slice(0, 3).map((c) => {
                    const dd = due(c, now);
                    return <li key={c.id ?? c.name}><Pk r={c} /> · <span className={dd.late ? "late" : undefined}>{dd.text}</span></li>;
                  })}
                </ul>
                {cs.length > 3 && <ShowAll n={cs.length} view={rowsView(`${d.name}'s open commitments`, cs, now)} />}
              </dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}

function Table({ d }: { d: TableData }) {
  const { now } = useContext(PeekCtx);
  const cut = d.rows.length > 9 ? 8 : 9;   // up to 9 in full; over 9, 8 and Show all
  if (d.of === "changes") {
    const rows = d.rows as ChangeRow[];
    const ref = (r: ChangeRow): Ref => (r.id ? { kind: "commitment", id: r.id, name: r.name } : r);
    return (
      <>
        <table className="tbl">
          <thead><tr><th scope="col">Entry</th><th scope="col">Change</th><th scope="col">When</th></tr></thead>
          <tbody>
            {rows.slice(0, cut).map((r, i) => (
              <tr key={i}>
                <td><Pk r={ref(r)} /></td>
                <td className="dim">{VERB[r.change] ?? r.change}{r.who ? ` by ${whoName(r.who)}` : ""}</td>
                <td className="rd dim">{when(r.at, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > 9 && (
          <ShowAll n={rows.length} view={{
            k: "list", kicker: "Changes", title: plural(rows.length, "change"),
            rows: rows.map((r) => ({ ref: ref(r), sub: `${VERB[r.change] ?? r.change}${r.who ? ` by ${whoName(r.who)}` : ""} · ${when(r.at, now)}` })),
          }} />
        )}
      </>
    );
  }
  const rows = d.rows as Row[];
  return (
    <>
      <table className="tbl">
        <thead><tr><th scope="col">Commitment</th><th scope="col">Due</th><th scope="col">Owner</th></tr></thead>
        <tbody>
          {rows.slice(0, cut).map((r, i) => {
            const dd = due(r, now);
            return (
              <tr key={r.id ?? i}>
                <td><Pk r={r} /></td>
                <td className={dd.late ? "dim late" : "dim"}>{dd.text}</td>
                <td className="rd"><span className="tow"><Face actor={ownerActor(r)} size={18} /><span>{r.owner ?? "You"}</span></span></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length > 9 && <ShowAll n={rows.length} view={rowsView("Commitments", rows, now)} />}
    </>
  );
}

function Chart({ d }: { d: ChartData }) {
  // the engine sends only days with changes: a quiet day between them is a 0 bar, not a gap
  const had = new Map(d.points.map((p) => [p.day, p.n]));
  const days: { day: string; n: number }[] = [];
  const [a, z] = [d.points[0]?.day, d.points.at(-1)?.day].map((x) => Date.parse(`${x}T00:00Z`));
  for (let t = a!; t <= z!; t += 864e5) {
    const day = new Date(t).toISOString().slice(0, 10);
    days.push({ day, n: had.get(day) ?? 0 });
  }
  // 12 bars at most: more days add up into bigger steps, so every value stays
  const step = Math.ceil(days.length / 12);
  const pts: { day: string; n: number }[] = [];
  for (let i = 0; i < days.length; i += step) {
    const part = days.slice(i, i + step);
    pts.push({ day: part[0]!.day, n: part.reduce((s, p) => s + p.n, 0) });
  }
  const mx = Math.max(1, ...pts.map((p) => p.n));
  const label = (day: string) => shortDate(parseLocal(day));
  const title = step > 1 ? `Changes per ${step} days` : "Changes per day";
  const n = { "--n": pts.length } as CSSProperties;
  return (
    <div className="obj sch" role="img" aria-label={`${title}: ${pts.map((p) => `${label(p.day)} ${p.n}`).join(", ")}`}>
      <b className="en">{title}<span className="n">{plural(pts.reduce((s, p) => s + p.n, 0), "change")}</span></b>
      <div className="bars" style={n} aria-hidden="true">
        {pts.map((p) => <span key={p.day}><b>{p.n}</b><i style={{ height: `${(p.n / mx) * 80}%` }} /></span>)}
      </div>
      <div className="xl2" style={n} aria-hidden="true">{pts.map((p) => <span key={p.day}>{label(p.day)}</span>)}</div>
    </div>
  );
}

function Timeline({ d }: { d: TimelineData }) {
  const { now } = useContext(PeekCtx);
  const ev = [...d.events].sort((a, b) => (a.when ?? "").localeCompare(b.when ?? ""));   // oldest first
  const row = (e: TimelineData["events"][number], i: number) => (
    <li key={i}>
      {e.who && <Face actor={actorOf(e.who)} size={22} />}
      <span className="x">{e.who && <b>{whoName(e.who)}</b>}<span>{e.what}</span></span>
      <time dateTime={e.when ?? undefined}>{when(e.when, now)}</time>
    </li>
  );
  return (
    <>
      <ol className="tml">{ev.slice(-5).map(row)}</ol>
      {ev.length > 5 && (
        <ShowAll n={ev.length} view={{
          k: "text", kicker: "What happened", title: plural(ev.length, "event"),
          paras: ev.map((e) => `${when(e.when, now)} · ${e.who ? `${whoName(e.who)}: ` : ""}${e.what}`),
        }} />
      )}
    </>
  );
}

function Diff({ d }: { d: DiffData }) {
  const { now } = useContext(PeekCtx);
  return (
    <div className="obj">
      <p className="meta">{[kindOf(d.kind)[0], d.when && `changed ${when(d.when, now)}`, d.who && `by ${whoName(d.who)}`].filter(Boolean).join(" · ")}</p>
      <b className="en">{d.name}</b>
      <dl className="kv">
        <dt>Before</dt><dd><del>{d.was}</del></dd>
        <dt>Now</dt><dd><ins>{d.now ?? "Nothing"}</ins></dd>
        {d.why && <><dt>Why</dt><dd className="dim">{d.why}</dd></>}
      </dl>
    </div>
  );
}

function Group({ d }: { d: GroupData }) {
  const { now } = useContext(PeekCtx);
  const name = (k: string | null) => (d.by === "owner" ? k ?? "You" : d.by === "project" ? k ?? "No project" : LANE[k ?? ""] ?? k ?? "No date");
  const all = d.groups.flatMap((g) => g.rows);
  const cut = d.groups.length > 4 || d.groups.some((g) => g.rows.length > 5);
  return (
    <>
      <div className="grp">
        {d.groups.slice(0, 4).map((g) => (
          <div className="og" key={g.key ?? ""}>
            <p className="gh">
              {d.by === "owner" ? <Face actor={ownerActor({ owner: g.key, owner_type: g.rows[0]?.owner_type })} size={22} />
                : <span className="dk"><Icon name={d.by === "project" ? "project" : "commitment"} /></span>}
              <b>{name(g.key)}</b><span className="dim">{g.rows.length}</span>
            </p>
            <ul className="grl">
              {g.rows.slice(0, 5).map((r, i) => {
                const dd = due(r, now);
                return <li key={r.id ?? i}><span><Pk r={r} /></span><span className={dd.late ? "late" : undefined}>{dd.text}</span></li>;
              })}
            </ul>
          </div>
        ))}
      </div>
      {cut && <ShowAll n={all.length} view={rowsView(`By ${d.by}`, all, now)} />}
    </>
  );
}

function Progress({ d }: { d: ProgressData }) {
  const { now } = useContext(PeekCtx);
  const total = d.done + d.open;
  const next = d.next && due(d.next, now);
  return (
    <div className="obj">
      <p className="meta">Project</p>
      <b className="en">{d.project.name}<span className="n">{plural(total, "commitment")}</span></b>
      {total > 0 ? (
        <>
          <div className="pv">
            <span><b>{d.done}</b> of {total} done</span>
            <span className="pgb" role="img" aria-label={`${d.done} of ${total} commitments done`}>
              <i style={{ width: `${(d.done / total) * 100}%` }} />
            </span>
          </div>
          <p className="pcm">
            {d.done} done · {d.open - d.overdue} on track
            {d.overdue > 0 && <> · <span className="late">{d.overdue} overdue</span></>}
            {d.next && next && <> · next: <Pk r={d.next} />, {d.next.owner ?? "you"}, <span className={next.late ? "late" : undefined}>{next.text}</span></>}
          </p>
        </>
      ) : (
        <p className="dim">No commitments in this project yet.</p>
      )}
    </div>
  );
}

function Choice({ d, picked, busy, onPick }: { d: ChoiceData; picked?: string; busy: boolean; onPick: (name: string) => void }) {
  const { now } = useContext(PeekCtx);
  return (
    // while you can pick, it waits for you: the one surface of an answer. Then plain rows on the ground
    <div className={picked || busy ? "pick" : "pick card"} role="group" aria-label="Which one?">
      {d.options.map((o) => (
        <button key={o.name} type="button" className="opt" aria-pressed={picked === o.name}
          disabled={busy || (!!picked && picked !== o.name)} onClick={() => !picked && onPick(o.name)}>
          <span className="ro" />
          <span className="x">
            <b>{o.name}</b>
            <small>
              {o.owner !== undefined || o.deadline !== undefined
                ? <><Face actor={ownerActor({ owner: o.owner ?? null, owner_type: o.owner_type })} size={16} />{o.owner ?? "You"} · {o.deadline ? when(o.deadline, now) : "no deadline"}</>
                : kindOf(o.kind)[0]}
            </small>
          </span>
        </button>
      ))}
    </div>
  );
}

function None({ d }: { d: NoneData }) {
  const words = [...new Set(d.searched.flatMap((t) => SEARCHED[t] ?? [t]))];
  const near = d.closest.map((c) => ({ kind: "entry", name: c.name }));
  return (
    <div className="none1">
      <p>Nothing in the ledger answers this.</p>
      <p className="dim">Searched {words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0]}.</p>
      {near.length > 0 && <p>Closest: <Refs refs={near} title="Closest" /></p>}
    </div>
  );
}

/** The element of an answer, or null for Text and for a type this UI does not know. */
export function Element(p: { type: string | null; data: unknown; picked?: string; busy: boolean; onPick: (name: string) => void }): ReactNode {
  const d = p.data as never;
  if (!d) return null;
  switch (p.type) {
    case "entry": return <Entry d={d} />;
    case "person": return <Person d={d} />;
    case "table": return <Table d={d} />;
    case "chart": return <Chart d={d} />;
    case "timeline": return <Timeline d={d} />;
    case "diff": return <Diff d={d} />;
    case "group": return <Group d={d} />;
    case "progress": return <Progress d={d} />;
    case "choice": return <Choice d={d} picked={p.picked} busy={p.busy} onPick={p.onPick} />;
    case "none": return <None d={d} />;
    default: return null;
  }
}

/** Every name the element shows already: the footer leaves them out. */
export function namesIn(data: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(data)) data.forEach((x) => namesIn(x, out));
  else if (data && typeof data === "object") {
    for (const [k, v] of Object.entries(data)) {
      if (k === "name" && typeof v === "string") out.add(v);
      else namesIn(v, out);
    }
  }
  return out;
}
