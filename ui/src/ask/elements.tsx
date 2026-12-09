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
  thumb: "M23.8 2H18.8V3.7H23.8zM25.5 3.7H17.2V5.3H25.5zM27.2 5.3H17.2V6.9H27.2zM20.5 6.9H15.5V8.6H20.5zM27.2 6.9H23.8V8.6H27.2zM20.5 8.6H15.5V10.2H20.5zM27.2 8.6H23.8V10.2H27.2zM18.8 10.2H13.8V11.8H18.8zM27.2 10.2H23.8V11.8H27.2zM18.8 11.8H13.8V13.5H18.8zM27.2 11.8H22.2V13.5H27.2zM17.2 13.5H12.1V15.1H17.2zM27.2 13.5H22.2V15.1H27.2zM15.5 15.1H3.8V16.7H15.5zM37.2 15.1H22.2V16.7H37.2zM15.5 16.7H2.1V18.4H15.5zM38.9 16.7H22.2V18.4H38.9zM5.4 18.4H2.1V20H5.4zM13.8 18.4H10.5V20H13.8zM38.9 18.4H33.9V20H38.9zM5.4 20H2.1V21.6H5.4zM13.8 20H10.5V21.6H13.8zM38.9 20H35.6V21.6H38.9zM5.4 21.6H2.1V23.3H5.4zM13.8 21.6H10.5V23.3H13.8zM38.9 21.6H33.9V23.3H38.9zM5.4 23.3H2.1V24.9H5.4zM13.8 23.3H10.5V24.9H13.8zM37.2 23.3H33.9V24.9H37.2zM5.4 24.9H2.1V26.5H5.4zM13.8 24.9H10.5V26.5H13.8zM37.2 24.9H33.9V26.5H37.2zM5.4 26.5H2.1V28.2H5.4zM13.8 26.5H10.5V28.2H13.8zM37.2 26.5H32.2V28.2H37.2zM5.4 28.2H2.1V29.8H5.4zM13.8 28.2H10.5V29.8H13.8zM37.2 28.2H32.2V29.8H37.2zM5.4 29.8H2.1V31.4H5.4zM13.8 29.8H10.5V31.4H13.8zM35.6 29.8H32.2V31.4H35.6zM5.4 31.4H2.1V33.1H5.4zM13.8 31.4H10.5V33.1H13.8zM35.6 31.4H32.2V33.1H35.6zM5.4 33.1H2.1V34.7H5.4zM13.8 33.1H10.5V34.7H13.8zM35.6 33.1H30.5V34.7H35.6zM33.9 34.7H2.1V36.3H33.9zM32.2 36.3H3.8V38H32.2z",
  send: "M21.6 6.9H18.4V8.6H21.6zM23.3 8.6H16.7V10.2H23.3zM24.9 10.2H15.1V11.8H24.9zM26.5 11.8H13.5V13.5H26.5zM16.7 13.5H11.8V15.1H16.7zM21.6 13.5H18.4V15.1H21.6zM28.2 13.5H23.3V15.1H28.2zM15.1 15.1H10.2V16.7H15.1zM21.6 15.1H18.4V16.7H21.6zM29.8 15.1H24.9V16.7H29.8zM13.5 16.7H8.6V18.4H13.5zM21.6 16.7H18.4V18.4H21.6zM31.4 16.7H26.5V18.4H31.4zM11.8 18.4H6.9V20H11.8zM21.6 18.4H18.4V20H21.6zM33.1 18.4H28.2V20H33.1zM10.2 20H6.9V21.6H10.2zM21.6 20H18.4V21.6H21.6zM33.1 20H29.8V21.6H33.1zM21.6 21.6H18.4V23.3H21.6zM21.6 23.3H18.4V24.9H21.6zM21.6 24.9H18.4V26.5H21.6zM21.6 26.5H18.4V28.2H21.6zM21.6 28.2H18.4V29.8H21.6zM21.6 29.8H18.4V31.4H21.6zM21.6 31.4H18.4V33.1H21.6z",
  back: "M27.2 8.6H23.8V10.2H27.2zM27.2 10.2H22.2V11.8H27.2zM25.5 11.8H20.5V13.5H25.5zM23.8 13.5H18.8V15.1H23.8zM22.2 15.1H17.2V16.7H22.2zM20.5 16.7H15.5V18.4H20.5zM18.8 18.4H13.8V20H18.8zM18.8 20H13.8V21.6H18.8zM20.5 21.6H15.5V23.3H20.5zM22.2 23.3H17.2V24.9H22.2zM23.8 24.9H18.8V26.5H23.8zM25.5 26.5H20.5V28.2H25.5zM27.2 28.2H22.2V29.8H27.2zM27.2 29.8H23.8V31.4H27.2z",
  down: "M11.8 13.5H8.6V15.1H11.8zM31.4 13.5H28.2V15.1H31.4zM13.5 15.1H8.6V16.7H13.5zM31.4 15.1H26.5V16.7H31.4zM15.1 16.7H10.2V18.4H15.1zM29.8 16.7H24.9V18.4H29.8zM16.7 18.4H11.8V20H16.7zM28.2 18.4H23.3V20H28.2zM18.4 20H13.5V21.6H18.4zM26.5 20H21.6V21.6H26.5zM24.9 21.6H15.1V23.3H24.9zM23.3 23.3H16.7V24.9H23.3zM21.6 24.9H18.4V26.5H21.6z",
};
export function Glyph({ name }: { name: keyof typeof GLYPH }) {
  return (
    <svg className="si" viewBox="0 0 40 40" fill="currentColor" shapeRendering="crispEdges" aria-hidden="true">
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
