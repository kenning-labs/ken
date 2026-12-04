// Ledger: it only shows. No cards and no Yes / No here: Home is the one place that asks. One page, a kind
// switcher (a select on a phone), the commitments' scopes, a "Changed by" filter, one visual per kind:
// commitments on a board by lane, projects and people as cards, decisions as rows with what they affect,
// rules as tiles, a kind an agent defined as a table of its fields. An entry opens its own page (ledger/Entry.tsx).
// Your own edits open in the peek: Add a kind at the end of the switcher, Edit kind on a defined kind (KindForm).
import { type MouseEvent, useState } from "react";
import { flushSync } from "react-dom";
import { Link, Navigate, Route, Routes, useNavigate, useParams, useSearchParams } from "react-router";
import type { Lane } from "../api";
import { type DefinedKind, type Kind, KINDS, LANES, RECENT, type Row, type Ruling, type Task, type World, affecting, changer,
  changers, definedKinds, dueLabel, entryPath, fieldLabel, laneOf, ownerActor, person, splitWhy } from "../ledger/data";
import { EntryPage } from "../ledger/Entry";
import { KindForm } from "../ledger/KindForm";
import "../ledger/ledger.css";
import { AffectChips, Empty, FieldValue, Readers, useDone, useTasks, useWorld } from "../ledger/shared";
import { type Actor, Boundary, Face, Icon, State } from "../parts";
import { hm, parseLocal, shortDate } from "../time";

export function Ledger() {
  return (
    <div className="ledger">
      <Routes>
        <Route index element={<Navigate to="commitments" replace />} />
        <Route path=":kind" element={<KindPage />} />
        <Route path=":kind/:key" element={<EntryPage />} />
      </Routes>
    </div>
  );
}

function KindPage() {
  const seg = useParams().kind;
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const world = useWorld();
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
  const rows: Row[] = world.data ? [...world.data.projects, ...world.data.people, ...world.data.decisions, ...world.data.preferences,
    ...(world.data.kinds ?? []).flatMap((d) => d.rows)] : [];
  const who = changers(rows);
  const setBy = (v: string) => setParams(v ? { by: v } : {}, { replace: true });

  return (
    <>
      <div className="ph"><h1>Ledger</h1></div>
      <div className="lfil">
        <nav className="seg kseg" aria-label="Kinds">
          {listed.map((x) => (
            <Link key={x.seg} to={`/ledger/${x.seg}${keep}`} aria-current={x.seg === k.seg ? "page" : undefined}>
              <Icon name={x.icon} />{x.label}
            </Link>
          ))}
          <button type="button" aria-haspopup="dialog" onClick={() => setForm("add")}><Icon name="plus" />Add a kind</button>
        </nav>
        {/* a phone: the switcher is a select, and Add a kind is its last choice */}
        <select className="sel ksel" aria-label="Kind" value={k.seg}
          onChange={(e) => (e.target.value === "+" ? setForm("add") : void navigate(`/ledger/${e.target.value}${keep}`))}>
          {listed.map((x) => <option key={x.seg} value={x.seg}>{x.label}</option>)}
          <option value="+">Add a kind…</option>
        </select>
      </div>
      {form && <KindForm edit={form === "edit" ? k.def : undefined} world={world.data} onClose={() => setForm(null)} />}
      {k.seg === "commitments" ? (
        <Boundary><Commitments scope={params.get("scope") === "open" ? "open" : ""} by={by} setBy={setBy} /></Boundary>
      ) : (
        <>
          <div className="lfil2">
            <ChangedBy who={who} by={by} setBy={setBy} />
            {k.def && <button type="button" className="lnk" aria-haspopup="dialog" onClick={() => setForm("edit")}><Icon name="pen" />Edit kind</button>}
          </div>
          <Boundary>
            {world.isPending ? <State>Loading the ledger…</State>
              : world.isError ? <State retry={() => void world.refetch()}>Could not load the ledger.</State>
              : <Records k={k} world={world.data} by={by} onShowAll={() => setBy("")} />}
          </Boundary>
        </>
      )}
    </>
  );
}

/** Who changed the rows last: you, each agent, Ken. */
function ChangedBy({ who, by, setBy }: { who: Actor[]; by: string; setBy: (v: string) => void }) {
  return (
    <label>
      Changed by
      <select className="sel" value={by} onChange={(e) => setBy(e.target.value)}>
        <option value="">Anyone</option>
        {who.map((a) => <option key={a.key} value={a.key}>{a.name}</option>)}
        {by && !who.some((a) => a.key === by) && <option value={by}>{by.replace(/^agent:/, "")}</option>}
      </select>
    </label>
  );
}

/** No row of a kind matches the filter: say so, and a way back. */
function NoMatch({ label, by, who, onShowAll }: { label: string; by: string; who: Actor[]; onShowAll: () => void }) {
  const name = who.find((a) => a.key === by)?.name ?? by.replace(/^agent:/, "");
  return (
    <p className="card emp">
      Nothing in {label} was changed by {name === "You" ? "you" : name}.
      <button type="button" className="lnk" onClick={onShowAll}>Show all</button>
    </p>
  );
}

// ── commitments: a board by lane. All = open, and closed in the last week; Open = open only ──
const CAP = 8;   // a lane shows this many cards, then "Show N more"

function Commitments({ scope, by, setBy }: { scope: "" | "open"; by: string; setBy: (v: string) => void }) {
  const tasks = useTasks();
  const { done, tick } = useDone();
  const [now] = useState(() => Date.now());
  const [full, setFull] = useState<Lane[]>([]);
  // the lane opens in place, and focus goes to the first card it shows, where the button was
  const showAll = (lane: Lane, e: MouseEvent<HTMLButtonElement>) => {
    const ul = e.currentTarget.previousElementSibling;
    flushSync(() => setFull((f) => [...f, lane]));
    ul?.querySelectorAll<HTMLElement>(".t a")[CAP]?.focus();
  };
  if (tasks.isPending) return <State>Loading commitments…</State>;
  if (tasks.isError) return <State retry={() => void tasks.refetch()}>Could not load commitments.</State>;
  const recent = (t: Task) => t.status === "done" && !!t.completed && parseLocal(t.completed) >= now - RECENT;
  const all = tasks.data.tasks.filter((t) => t.status === "open" || recent(t));
  const open = all.filter((t) => t.status === "open");
  const who = changers(all);
  const shown = (scope === "open" ? open : all).filter((t) => !by || changer(t).key === by);
  const k = KINDS[0]!;
  // open first, so the cap never hides an open card behind a done one; then by deadline
  const order = (a: Task, b: Task) => Number(a.status !== "open") - Number(b.status !== "open")
    || (a.deadline ?? "9").localeCompare(b.deadline ?? "9") || a.text.localeCompare(b.text);
  return (
    <>
      <div className="lfil2">
        <nav className="seg" aria-label="Which commitments">
          <Link to="/ledger/commitments" aria-current={scope === "" ? "page" : undefined} title="Open, and done in the last 7 days">
            All <span className="n">{all.length}</span>
          </Link>
          <Link to="/ledger/commitments?scope=open" aria-current={scope === "open" ? "page" : undefined}>
            Open <span className="n">{open.length}</span>
          </Link>
        </nav>
        <ChangedBy who={who} by={by} setBy={setBy} />
      </div>
      {!all.length ? (
        <Empty k={k}>When you or an agent adds one, it shows here in its deadline lane.</Empty>
      ) : by && !shown.length ? (
        <NoMatch label="commitments" by={by} who={who} onShowAll={() => setBy("")} />
      ) : (
        <div className="board">
          {LANES.map(([lane, label]) => {
            const g = shown.filter((t) => laneOf(t, now) === lane).sort(order);
            const late = lane === "overdue";
            const cut = full.includes(lane) ? g : g.slice(0, CAP);
            return (
              <section key={lane} className={`bcol${late ? " late" : ""}`} aria-label={label}>
                <h2>{late && <Icon name="alert" />}{label} <span className="n">{g.filter((t) => !done(t)).length}</span></h2>
                {g.length ? (
                  <>
                    <ul>{cut.map((t) => <CommitmentCard key={t.id} t={t} now={now} done={done(t)} late={late} onTick={tick} />)}</ul>
                    {cut.length < g.length && (
                      <button type="button" className="lnk more" onClick={(e) => showAll(lane, e)}>Show {g.length - cut.length} more</button>
                    )}
                  </>
                ) : (
                  <p className="dim none">Nothing {late ? "overdue" : lane === "someday" ? "later" : `due ${lane}`}.</p>
                )}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

function CommitmentCard({ t, now, done, late, onTick }: { t: Task; now: number; done: boolean; late: boolean; onTick: (t: Task) => void }) {
  const owner = ownerActor(t);
  const day = dueLabel(t, now);
  const slot = t.slot && day && !day.includes("·") ? ` · ${hm(parseLocal(t.slot.start))}` : "";
  return (
    <li className={`card cm${done ? " done" : ""}`}>
      <div className="t">
        <button type="button" className="chk" role="checkbox" aria-checked={done} aria-disabled={done}
          aria-label={`Done: ${t.text}`} onClick={() => !done && onTick(t)} />
        <Link to={entryPath(KINDS[0]!, t.id)}>{t.text}</Link>
      </div>
      <div className="f">
        <span className="who"><Face actor={owner} size={24} /><span>{owner.name}</span></span>
        {done ? <span className="dn"><Icon name="check" />Done</span>
          : late ? <span className="latei"><Icon name="alert" />{day}</span>
          : <span>{day ? day + slot : "No deadline"}</span>}
      </div>
    </li>
  );
}

// ── the record kinds, from `world` ──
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

function Projects({ rows, world }: { rows: World["projects"]; world: World }) {
  const tasks = useTasks().data?.tasks;
  return (
    <div className="grid">
      {rows.map((p) => {
        const cs = (tasks ?? []).filter((t) => t.project === p.name && t.status !== "dropped");
        const dn = cs.filter((t) => t.status === "done").length;
        const faces = new Map([...p.people.map((x) => person(x.name)), ...cs.filter((t) => t.status === "open").map(ownerActor)].map((a) => [a.key, a]));
        const rules = affecting(world, p.name, "project");
        const n = (c: number, one: string, many: string) => `${c} ${c === 1 ? one : many}`;
        const parent = p.projects.find((x) => x.text === `${p.name} is part of ${x.name}`);
        return (
          <Link key={p.id} className="card pj" to={entryPath(KINDS[1]!, p.name)}>
            <span className="top">
              <b>{p.name}</b>
              <span className="stack">{[...faces.values()].slice(0, 5).map((a) => <Face key={a.key} actor={a} size={28} />)}</span>
            </span>
            {p.note && <p>{p.note}</p>}
            {tasks && (cs.length ? (
              <>
                <span className="meter" role="img" aria-label={`${dn} of ${cs.length} commitments done`}><i style={{ width: `${(dn / cs.length) * 100}%` }} /></span>
                <span className="ft">{dn} of {n(cs.length, "commitment", "commitments")} done{p.late ? ` · ${p.late} overdue` : ""}</span>
              </>
            ) : <span className="ft">No commitments</span>)}
            <span className="cnts2">
              {[parent && `Part of ${parent.name}`, n(rules.filter((r) => r.id.startsWith("decisions.")).length, "decision", "decisions"),
                n(rules.filter((r) => r.id.startsWith("preferences.")).length, "rule", "rules"), n(p.people.length, "person", "people")]
                .filter(Boolean).join(" · ")}
            </span>
          </Link>
        );
      })}
    </div>
  );
}

function People({ rows }: { rows: World["people"] }) {
  const tasks = useTasks().data?.tasks;
  return (
    <div className="grid">
      {rows.map((p) => {
        const owns = (tasks ?? []).filter((t) => t.status === "open" && t.owner === p.name).length;
        return (
          <Link key={p.id} className="card pc" to={entryPath(KINDS[2]!, p.name)}>
            <Face actor={person(p.name)} size={72} />
            <b>{p.name}</b>
            {p.note && <span className="r">{p.note}</span>}
            <span className="chips">
              {p.projects.map((x) => <span key={x.name} className="chip"><Icon name="project" /><span>{x.name}</span></span>)}
              {tasks && <span className="chip"><Icon name="commitment" /><span>{owns} open {owns === 1 ? "commitment" : "commitments"}</span></span>}
            </span>
          </Link>
        );
      })}
    </div>
  );
}

function Decisions({ rows }: { rows: Ruling[] }) {
  return (
    <ul className="dlist">
      {rows.map((d) => {
        const who = d.owner ? person(d.owner) : changer(d);
        const [what, why] = splitWhy(d.note);
        return (
          <li key={d.id} className="drow">
            <div>
              <Link className="dn2" to={entryPath(KINDS[3]!, d.name)}>{d.name}</Link>
              {(why || what) && <p className="wy">{why || what}</p>}
            </div>
            <div><span className="lab">Affects</span><AffectChips r={d} /></div>
            <div><span className="lab">Read by</span><Readers id={d.id} name={d.name} ns="decisions" /></div>
            <div className="dm4">
              <span className="lab">{d.owner ? "Decided" : "Added"}</span>
              <span className="who"><Face actor={who} size={20} /><span>{who.name}</span></span>
              {d.updated && <time>{shortDate(parseLocal(d.updated))}</time>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function Rules({ rows }: { rows: Ruling[] }) {
  return (
    <div className="tiles">
      {rows.map((r) => (
        <Link key={r.id} className="card rt" to={entryPath(KINDS[4]!, r.name)}>
          <b>{r.name}</b>
          {r.note && <span className="gist">{r.note}</span>}
          <span className="rtm">
            <span>For</span>
            <span className="aff">{r.affects.length ? `${r.affects[0]!.name}${r.affects.length > 1 ? ` +${r.affects.length - 1}` : ""}` : "every agent"}</span>
            <span className="sep" aria-hidden="true" />
            <span>Read</span><Readers id={r.id} name={r.name} ns="preferences" compact />
          </span>
        </Link>
      ))}
    </div>
  );
}

/** A kind an agent defined: one row per record, a column per field in the definition's order, and who changed it. */
function Fields({ k, def, rows, world }: { k: Kind; def: DefinedKind; rows: Row[]; world: World }) {
  const names = Object.keys(def.fields);
  return (
    <div className="ftab card">
      <table>
        <thead>
          <tr><th scope="col">Name</th>{names.map((f) => <th key={f} scope="col">{fieldLabel(f)}</th>)}<th scope="col">Changed</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const who = changer(r);
            return (
              <tr key={r.id}>
                <th scope="row"><Link to={entryPath(k, r.name)}>{r.name}</Link></th>
                {names.map((f) => <td key={f}><FieldValue f={def.fields[f]!} v={r.fields?.[f]} world={world} /></td>)}
                <td><span className="who"><Face actor={who} size={20} /><span>{who.name}</span></span>
                  {r.updated && <time>{shortDate(parseLocal(r.updated))}</time>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
