// Ledger: it only shows. No cards and no Yes / No here: Home is the one place that asks. One bar: the kinds as quiet
// tabs (a select on a phone), then the filters (the commitments' scopes, "Changed by"). Under it, on the ground with
// hairlines: the commitments on a board by deadline, each the same row as Due on Home; projects, people, decisions,
// rules and a kind an agent defined as tables. A name opens its entry in the peek; Cmd/Ctrl-click opens its page
// (ledger/Entry.tsx). Your own edits open in the peek too: Add a kind, and Edit kind on a defined kind (KindForm).
import { type MouseEvent, type ReactNode, useState } from "react";
import { flushSync } from "react-dom";
import { Link, Navigate, Route, Routes, useNavigate, useParams, useSearchParams } from "react-router";
import type { Lane } from "../api";
import { type DefinedKind, type Kind, KINDS, LANES, RECENT, type Row, type Ruling, type Task, type World, affecting, changer,
  changers, definedKinds, fieldLabel, laneOf, ownerActor, person, splitWhy } from "../ledger/data";
import { EntryPage, EntryPeek } from "../ledger/Entry";
import { KindForm } from "../ledger/KindForm";
import "../ledger/ledger.css";
import { Affects, AssignMenu, Empty, EntryLink, FieldValue, Readers, useDone, useTasks, useWorld } from "../ledger/shared";
import { type Actor, Boundary, Face, Icon, State } from "../parts";
import { dateOnly, dayKey, dayLabel, hm, parseLocal, shortDate } from "../time";

export function Ledger() {
  return (
    <div className="ledger">
      <EntryPeek>
        <Routes>
          <Route index element={<Navigate to="commitments" replace />} />
          <Route path=":kind" element={<KindPage />} />
          <Route path=":kind/:key" element={<EntryPage />} />
        </Routes>
      </EntryPeek>
    </div>
  );
}

/** The board's commitments: open ones, and the ones closed in the last week. */
function board(tasks: Task[], now: number) {
  const recent = (t: Task) => t.status === "done" && !!t.completed && parseLocal(t.completed) >= now - RECENT;
  const all = tasks.filter((t) => t.status === "open" || recent(t));
  return { all, open: all.filter((t) => t.status === "open") };
}

function KindPage() {
  const seg = useParams().kind;
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const world = useWorld();
  const tasks = useTasks();
  const [now] = useState(() => Date.now());
  const [form, setForm] = useState<"add" | "edit" | null>(null);
  const listed = [...KINDS, ...definedKinds(world.data)];      // the kinds agents defined come with the world
  const k = listed.find((x) => x.seg === seg);
  if (!k && !world.data) {                     // an unknown kind redirects only once the world says it is unknown
    return world.isError ? <State retry={() => void world.refetch()}>Could not load the ledger.</State>
      : <State>Loading the ledger…</State>;
  }
  if (!k) return <Navigate to="/ledger/commitments" replace />;
  const by = params.get("by") ?? "";
  const keep = by ? `?by=${encodeURIComponent(by)}` : "";
  const setBy = (v: string) => setParams(v ? { by: v } : {}, { replace: true });
  const cm = k.seg === "commitments";
  const scope = params.get("scope") === "open" ? "open" : "";
  const b = board(tasks.data?.tasks ?? [], now);
  const rows: Row[] = world.data ? [...world.data.projects, ...world.data.people, ...world.data.decisions, ...world.data.preferences,
    ...(world.data.kinds ?? []).flatMap((d) => d.rows)] : [];
  const who = changers(cm ? b.all : rows);

  return (
    <>
      <h1 className="sr-only">Ledger</h1>
      <div className="lbar">
        <nav className="seg kinds" aria-label="Kinds">
          {listed.map((x) => (
            <Link key={x.seg} to={`/ledger/${x.seg}${keep}`} aria-current={x.seg === k.seg ? "page" : undefined}>{x.label}</Link>
          ))}
          <button type="button" className="add" aria-haspopup="dialog" onClick={() => setForm("add")}><Icon name="plus" />Add a kind</button>
        </nav>
        {/* a phone: the kinds are a select, and Add a kind is its last choice */}
        <span className="sel ksel">
          <select aria-label="Kind" value={k.seg}
            onChange={(e) => (e.target.value === "+" ? setForm("add") : void navigate(`/ledger/${e.target.value}${keep}`))}>
            {listed.map((x) => <option key={x.seg} value={x.seg}>{x.label}</option>)}
            <option value="+">Add a kind…</option>
          </select>
        </span>
        <div className="lfil">
          {cm && (
            <nav className="seg" aria-label="Which commitments">
              <Link to="/ledger/commitments" aria-current={scope === "" ? "page" : undefined} title="Open, and done in the last 7 days">
                All <span className="n">{tasks.data && b.all.length}</span>
              </Link>
              <Link to="/ledger/commitments?scope=open" aria-current={scope === "open" ? "page" : undefined}>
                Open <span className="n">{tasks.data && b.open.length}</span>
              </Link>
            </nav>
          )}
          <ChangedBy who={who} by={by} setBy={setBy} />
          {k.def && <button type="button" className="lnk" aria-haspopup="dialog" onClick={() => setForm("edit")}><Icon name="pen" />Edit kind</button>}
        </div>
      </div>
      {form && <KindForm edit={form === "edit" ? k.def : undefined} world={world.data} onClose={() => setForm(null)} />}
      <div className="lpane">
        <Boundary>
          {cm ? (
            tasks.isPending ? <State>Loading commitments…</State>
              : tasks.isError ? <State retry={() => void tasks.refetch()}>Could not load commitments.</State>
              : <Commitments all={b.all} shown={(scope === "open" ? b.open : b.all).filter((t) => !by || changer(t).key === by)}
                  now={now} by={by} who={who} onShowAll={() => setBy("")} />
          ) : world.isPending ? <State>Loading the ledger…</State>
            : world.isError ? <State retry={() => void world.refetch()}>Could not load the ledger.</State>
            : <Records k={k} world={world.data} by={by} onShowAll={() => setBy("")} />}
        </Boundary>
      </div>
    </>
  );
}

/** Who changed the rows last: you, each agent, Ken. */
function ChangedBy({ who, by, setBy }: { who: Actor[]; by: string; setBy: (v: string) => void }) {
  return (
    <label>
      Changed by
      <span className="sel">
        <select value={by} onChange={(e) => setBy(e.target.value)}>
          <option value="">Anyone</option>
          {who.map((a) => <option key={a.key} value={a.key}>{a.name}</option>)}
          {by && !who.some((a) => a.key === by) && <option value={by}>{by.replace(/^agent:/, "")}</option>}
        </select>
      </span>
    </label>
  );
}

/** No row of a kind matches the filter: say so, and a way back. */
function NoMatch({ label, by, who, onShowAll }: { label: string; by: string; who: Actor[]; onShowAll: () => void }) {
  const name = who.find((a) => a.key === by)?.name ?? by.replace(/^agent:/, "");
  return (
    <p className="lemp">
      Nothing in {label} was changed by {name === "You" ? "you" : name}.{" "}
      <button type="button" className="lnk in" onClick={onShowAll}>Show all</button>
    </p>
  );
}

// ── commitments: a board by deadline. All = open, and closed in the last week; Open = open only ──
const CAP = 8;   // a lane shows this many rows, then "Show N more"

function Commitments({ all, shown, now, by, who, onShowAll }:
  { all: Task[]; shown: Task[]; now: number; by: string; who: Actor[]; onShowAll: () => void }) {
  const { done, tick } = useDone();
  const [full, setFull] = useState<Lane[]>([]);
  // the lane opens in place, and focus goes to the first row it shows, where the button was
  const showAll = (lane: Lane, e: MouseEvent<HTMLButtonElement>) => {
    const ul = e.currentTarget.previousElementSibling;
    flushSync(() => setFull((f) => [...f, lane]));
    ul?.querySelectorAll<HTMLElement>("a.tx")[CAP]?.focus();
  };
  if (!all.length) return <Empty k={KINDS[0]!}>When you or an agent adds one, it shows here in its deadline lane.</Empty>;
  if (by && !shown.length) return <NoMatch label="commitments" by={by} who={who} onShowAll={onShowAll} />;
  // open first, so the cap never hides an open row behind a done one; then by deadline
  const order = (a: Task, b: Task) => Number(a.status !== "open") - Number(b.status !== "open")
    || (a.deadline ?? "9").localeCompare(b.deadline ?? "9") || a.text.localeCompare(b.text);
  return (
    <div className="board">
      {LANES.map(([lane, label]) => {
        const g = shown.filter((t) => laneOf(t, now) === lane).sort(order);
        const cut = full.includes(lane) ? g : g.slice(0, CAP);
        return (
          <section key={lane} className="bcol" aria-label={label}>
            <h2>{label} <span className="n">{g.filter((t) => !done(t)).length}</span></h2>
            {g.length ? (
              <>
                <ul className="todo">{cut.map((t) => <CommitmentRow key={t.id} t={t} now={now} done={done(t)} onTick={tick} />)}</ul>
                {cut.length < g.length && (
                  <button type="button" className="lnk" onClick={(e) => showAll(lane, e)}>Show {g.length - cut.length} more</button>
                )}
              </>
            ) : (
              <p className="none">Nothing {lane === "overdue" ? "overdue" : lane === "someday" ? "later" : `due ${lane}`}.</p>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** When, as Due on Home says it: overdue in red with its day; today with its slot or the time it is due by; another
 *  day its date. A closed one: when it was done. */
function when(t: Task, now: number, done: boolean): ReactNode {
  if (done) {
    if (!t.completed) return "done";
    const c = parseLocal(t.completed);
    return dayKey(c) === dayKey(now) ? `done at ${hm(c)}` : `done ${dayLabel(c, now)}`;
  }
  if (!t.deadline) return "no deadline";
  const d = parseLocal(t.deadline);
  if (laneOf(t, now) === "overdue") return <em className="late">overdue, {dayLabel(d, now)}</em>;
  if (dayKey(d) !== dayKey(now)) return dayLabel(d, now);
  const at = t.slot ? hm(parseLocal(t.slot.start)) : dateOnly(t.deadline) ? "" : `by ${hm(d)}`;
  return `today${at && ` ${at}`}`;
}

/** The same row as Due on Home: a tick, the text (it opens the entry), the owner (it opens Assign to…) and when. */
function CommitmentRow({ t, now, done, onTick }: { t: Task; now: number; done: boolean; onTick: (t: Task) => void }) {
  const owner = ownerActor(t);
  return (
    <li className={done ? "du done" : "du"}>
      <button type="button" className="chk" role="checkbox" aria-checked={done} aria-disabled={done}
        aria-label={`Done: ${t.text}`} onClick={() => !done && onTick(t)} />
      <span className="x">
        <EntryLink className="tx" k={KINDS[0]!} name={t.id}>{t.text}</EntryLink>
        <span className="m">
          {owner.kind !== "you" && <Face actor={owner} size={16} />}
          <span>{done || t.status !== "open" ? owner.name : <AssignMenu t={t} owner={owner} />} · {when(t, now, done)}</span>
        </span>
      </span>
    </li>
  );
}

// ── the record kinds, from `world`: a table each, on the ground with hairlines ──
function Records({ k, world, by, onShowAll }: { k: Kind; world: World; by: string; onShowAll: () => void }) {
  const all: Row[] = k.def ? k.def.rows : k.seg === "projects" ? world.projects : k.seg === "people" ? world.people
    : k.seg === "decisions" ? world.decisions : world.preferences;
  const rows = all.filter((r) => !by || changer(r).key === by);
  if (!all.length) {
    return (
      <Empty k={k}>
        {k.seg === "decisions" ? "When an agent saves a decision, it shows here with what it affects and which agents read it."
          : k.seg === "rules" ? "A rule is a standing preference that agents read before they act."
          : k.def ? "When you or an agent adds one, it shows here."
          : `When you or an agent adds a ${k.one}, it shows here.`}
      </Empty>
    );
  }
  if (!rows.length) return <NoMatch label={k.label.toLowerCase()} by={by} who={changers(all)} onShowAll={onShowAll} />;
  if (k.def) return <Fields k={k} def={k.def} rows={rows} world={world} />;
  if (k.seg === "projects") return <Projects rows={rows as World["projects"]} world={world} />;
  if (k.seg === "people") return <People rows={rows as World["people"]} />;
  return k.seg === "decisions" ? <Decisions rows={rows as Ruling[]} /> : <Rules rows={rows as Ruling[]} />;
}

/** A table: a soft head, then a row each. On a phone each row is a block, each cell under its column's name. */
function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <table className="ltb">
      <thead><tr>{head.map((h, i) => <th key={h} scope="col" className={i ? undefined : "w1"}>{h}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  );
}

/** Who changed a row, and when: "You · 8 Dec". */
const Changed = ({ r, who = changer(r) }: { r: Row; who?: Actor }) =>
  <><span>{who.name}</span>{r.updated && ` · ${shortDate(parseLocal(r.updated))}`}</>;

function Projects({ rows, world }: { rows: World["projects"]; world: World }) {
  const tasks = useTasks().data?.tasks;
  const n = (c: number, one: string, many: string) => `${c} ${c === 1 ? one : many}`;
  return (
    <Table head={["Project", "Done", "Holds", "Agents"]}>
      {rows.map((p) => {
        const cs = (tasks ?? []).filter((t) => t.project === p.name && t.status !== "dropped");
        const dn = cs.filter((t) => t.status === "done").length;
        const agents = [...new Map(cs.filter((t) => t.status === "open").map(ownerActor).filter((a) => a.kind === "agent")
          .map((a) => [a.key, a])).values()];
        const rules = affecting(world, p.name, "project");
        const parent = p.projects.find((x) => x.text === `${p.name} is part of ${x.name}`);
        return (
          <tr key={p.id}>
            <td><EntryLink className="nm" k={KINDS[1]!} name={p.name} />{p.note && <span className="ds">{p.note}</span>}</td>
            <td data-l="Done">
              {tasks && (cs.length ? (
                <>
                  <span className="lprog" role="img" aria-label={`${dn} of ${n(cs.length, "commitment", "commitments")} done`}>
                    <span className="lmeter"><i style={{ width: `${(dn / cs.length) * 100}%` }} /></span>{dn} of {cs.length}
                  </span>
                  <span className="mt">commitments done{p.late ? <> · <span className="late">{p.late} overdue</span></> : ""}</span>
                </>
              ) : <span className="dim">No commitments</span>)}
            </td>
            <td data-l="Holds" className="dim">
              {[parent && `Part of ${parent.name}`, n(rules.filter((r) => r.id.startsWith("decisions.")).length, "decision", "decisions"),
                n(rules.filter((r) => r.id.startsWith("preferences.")).length, "rule", "rules"), n(p.people.length, "person", "people")]
                .filter(Boolean).join(" · ")}
            </td>
            <td data-l="Agents">
              {agents.length > 0 && (
                <span className="faces" role="img" aria-label={agents.map((a) => a.name).join(", ")}>
                  {agents.slice(0, 5).map((a) => <Face key={a.key} actor={a} size={18} />)}
                </span>
              )}
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

function People({ rows }: { rows: World["people"] }) {
  const tasks = useTasks().data?.tasks;
  return (
    <Table head={["Person", "Projects", "Open commitments"]}>
      {rows.map((p) => {
        const owns = (tasks ?? []).filter((t) => t.status === "open" && t.owner === p.name).length;
        return (
          <tr key={p.id}>
            <td>
              <span className="pn">
                <Face actor={person(p.name)} size={28} />
                <span><EntryLink className="nm" k={KINDS[2]!} name={p.name} />{p.note && <span className="mt">{p.note}</span>}</span>
              </span>
            </td>
            <td data-l="Projects">
              {p.projects.length ? p.projects.map((x, i) => (
                <span key={x.name}>{i > 0 && ", "}<EntryLink k={KINDS[1]!} name={x.name} /></span>
              )) : <span className="dim">None</span>}
            </td>
            <td data-l="Open">{tasks && (owns ? `${owns} open` : <span className="dim">None</span>)}</td>
          </tr>
        );
      })}
    </Table>
  );
}

function Decisions({ rows }: { rows: Ruling[] }) {
  return (
    <Table head={["Decision", "Affects", "Read by", "Saved by"]}>
      {rows.map((d) => {
        const [what, why] = splitWhy(d.note);
        return (
          <tr key={d.id}>
            <td><EntryLink className="nm" k={KINDS[3]!} name={d.name} />{(why || what) && <span className="ds">{why || what}</span>}</td>
            <td data-l="Affects"><Affects r={d} /></td>
            <td data-l="Read by" className="nw"><Readers id={d.id} name={d.name} ns="decisions" compact /></td>
            <td data-l="Saved by" className="dim nw"><Changed r={d} who={d.owner ? person(d.owner) : undefined} /></td>
          </tr>
        );
      })}
    </Table>
  );
}

function Rules({ rows }: { rows: Ruling[] }) {
  return (
    <Table head={["Rule", "For", "Read by"]}>
      {rows.map((r) => (
        <tr key={r.id}>
          <td><EntryLink className="nm" k={KINDS[4]!} name={r.name} />{r.note && <span className="ds">{r.note}</span>}</td>
          <td data-l="For"><Affects r={r} /></td>
          <td data-l="Read by" className="nw"><Readers id={r.id} name={r.name} ns="preferences" compact /></td>
        </tr>
      ))}
    </Table>
  );
}

/** A kind an agent defined: one row per record, a column per field in the definition's order, and who changed it. */
function Fields({ k, def, rows, world }: { k: Kind; def: DefinedKind; rows: Row[]; world: World }) {
  const names = Object.keys(def.fields);
  return (
    <div className="tscroll">
      <Table head={["Name", ...names.map(fieldLabel), "Changed"]}>
        {rows.map((r) => (
          <tr key={r.id}>
            <td><EntryLink className="nm" k={k} name={r.name} /></td>
            {names.map((f) => <td key={f} data-l={fieldLabel(f)}><FieldValue f={def.fields[f]!} v={r.fields?.[f]} world={world} /></td>)}
            <td data-l="Changed" className="dim nw"><Changed r={r} /></td>
          </tr>
        ))}
      </Table>
    </div>
  );
}
