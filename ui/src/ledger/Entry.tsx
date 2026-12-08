// One ledger entry: a commitment, a project, a person, a decision, a rule, an asset, a fact or a record of a defined
// kind. The page and the peek show the same model (useEntry): the kind, the title, one line of what it is, the
// state that matters (overdue, done), a decision's why, the one blue surface when a card about it waits, the facts
// as a hairline list, the history. The page adds Source and Updated, the whole history, and a commitment's own
// edits: Mark done, and Change deadline and Reassign in place under the actions. It shows; Home asks.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router";
import { type Card, api } from "../api";
import { YOU, actorOf, cardLabel } from "../home/model";
import { type Actor, Face, Icon, Peek, State, copy, toast } from "../parts";
import { dateOnly, dayKey, dayLabel, hm, parseLocal } from "../time";
import { type Entry, type Kind, KINDS, type Row, type Ruling, type Task, type World, affecting, changer, deadlineLane,
  dueLabel, entryPath, fieldLabel, kindOf, kindOfNoun, laneOf, ledger, ownerActor, person, splitWhy } from "./data";
import "./ledger.css";   // the Peek opens on Home and Ask too
import { Affects, EntryLink, FieldValue, PeekLinks, Readers, useAgents, useDone, useTasks, useWorld } from "./shared";

type Fact = [string, ReactNode];
/** One row of History: a face, what happened (and the value it had), when. */
interface Line { key: string; actor: Actor; what: string; was?: string; at: string | null }
interface Model {
  title: string;
  kindLine: string;
  face?: Actor;
  note?: string;
  why?: string;
  facts: Fact[];
  source?: Actor;
  updated?: string | null;
  lines: Line[] | null;      // null: still loading
  more?: boolean;
  task?: Task;
  askId: string;
}
type Got = { m?: Model; pending?: true; failed?: () => void; missing?: string };

const when = (iso: string, now: number) => {
  const m = parseLocal(iso);
  return `${dayLabel(m, now)}, ${hm(m)}`;
};
const low = (s: string) => s.replace(/^Today/, "today");
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1).replaceAll("_", " ");
const lines = (xs: ReactNode[]) => xs.map((x, i) => <span key={i} className="eli">{x}</span>);

/** A face and a name: a person's opens their entry, an agent's its page. */
function Who({ a }: { a: Actor }) {
  return (
    <span className="ew">
      <Face actor={a} size={18} />
      {a.kind === "person" ? <EntryLink k={KINDS[2]!} name={a.name} />
        : a.kind === "agent" ? <Link to={`/agents/${encodeURIComponent(a.name)}`}>{a.name}</Link> : <span>{a.name}</span>}
    </span>
  );
}

// ── the model ──
const VERB: Record<string, string> = {
  created: "Added", done: "Marked done", dropped: "Dropped", rescheduled: "Deadline moved", assigned: "Owner changed",
  linked: "Linked", unlinked: "Unlinked", updated: "Changed",
};

const pick = (w: World | undefined, k: Kind, name: string): (Row & Partial<World["projects"][number] & Ruling>) | undefined => {
  if (!w) return undefined;
  const rows: Row[] = k.def ? k.def.rows : k.seg === "projects" ? w.projects : k.seg === "people" ? w.people
    : k.seg === "assets" ? w.assets : k.seg === "decisions" ? w.decisions : k.seg === "rules" ? w.preferences : [];
  return rows.find((r) => r.name === name);
};

/** The card about this entry that waits on Home, if one does. */
function useWaiting(name: string, task?: string): Card | undefined {
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  return cards.data?.find((c) => (task && c.task_id === task) || cardLabel(c).toLowerCase() === name.toLowerCase());
}

function useEntry(k: Kind, key: string, now: number): Got {
  const cm = k.seg === "commitments";
  const noun = k.seg === "rules" ? "preference" : k.one;
  const world = useWorld();
  const tasks = useTasks();
  const entry = useQuery({ queryKey: ["entry", noun, key], queryFn: () => ledger.entry(key, noun), enabled: !cm });
  const t = cm ? tasks.data?.tasks.find((x) => x.id === key) : undefined;
  // a commitment's own rows since it was added, and the card answers that went with them
  const changes = useQuery({
    queryKey: ["changes", "task", key, t?.created],
    queryFn: () => api.changes(t!.created!.slice(0, 10)),
    enabled: !!t?.created,
  });
  if (cm) {
    if (tasks.isPending) return { pending: true };
    if (tasks.isError) return { failed: () => void tasks.refetch() };
    if (!t) return { missing: "Ken holds no commitment with this id, or it closed long ago." };
    return { m: commitment(t, changes.data, now) };
  }
  if (entry.isPending) return { pending: true };
  if (entry.isError) return { failed: () => void entry.refetch() };
  if (!entry.data.known) return { missing: `Ken holds no ${k.one} with this name. It may have been renamed or forgotten.` };
  return { m: record(k, entry.data, world.data, tasks.data?.tasks, now) };
}

function commitment(t: Task, changes: Awaited<ReturnType<typeof api.changes>> | undefined, now: number): Model {
  const deadline = dueLabel(t, now);
  const late = t.status === "open" && laneOf(t, now) === "overdue";
  const mine = (changes?.changes ?? []).filter((c) => c.task_id === t.id);
  const cards = new Set(mine.map((c) => c.card_id).filter(Boolean));
  // newest first; at the same minute, the later row first (your yes above the change it let in)
  const rows = (changes?.changes ?? []).filter((c) => c.task_id === t.id || (c.change === "answered" && cards.has(c.card_id)))
    .reverse().sort((a, b) => b.at.localeCompare(a.at));
  const facts: Fact[] = [
    ["Owner", <Who a={ownerActor(t)} />],
    ["Deadline", !deadline ? <span className="dim">None</span> : (
      <span className={late ? "late" : undefined}>
        {deadline}{t.slot && ` · slot ${dayLabel(parseLocal(t.slot.start), now)}, ${hm(parseLocal(t.slot.start))}`}
      </span>
    )],
  ];
  if (t.project) facts.push(["Part of", <EntryLink k={KINDS[1]!} name={t.project} />]);
  if (t.depends_on?.length) facts.push(["Waits on", lines(t.depends_on.map((d) => <EntryLink k={KINDS[0]!} name={d.id}>{d.text}</EntryLink>))]);
  const first = rows.find((c) => c.change === "created");
  return {
    title: t.text,
    kindLine: `Commitment${t.project ? ` · ${t.project}` : ""}`,
    facts,
    task: t,
    askId: t.id,
    source: first ? actorOf(first.who, first.by) : undefined,
    updated: rows[0]?.at ?? t.created,
    lines: changes ? rows.map((c, i) => ({
      key: String(i), actor: actorOf(c.who, c.by), at: c.at,
      what: c.change === "answered" ? `You said ${c.answer === "no" ? "no" : "yes"}` : VERB[c.change] ?? "Changed",
    })) : null,
    more: changes?.more,
  };
}

function record(k: Kind, e: Entry, w: World | undefined, tasks: Task[] | undefined, now: number): Model {
  const noun = k.seg === "rules" ? "preference" : k.one;
  const row = pick(w, k, e.name);
  const rulings = affecting(w, e.name, noun);
  const links = (rel: string[], ns: string) => (e.links ?? []).filter((l) => rel.includes(l.rel) && kindOfNoun(l.kind)?.seg === ns);
  const list = (ls: { name: string }[], to: Kind) => lines(ls.map((l) => <EntryLink k={to} name={l.name} />));
  const facts: Fact[] = [];

  if (k.seg === "people") {
    const pj = links(["member", "owner", "client"], "projects");
    const owns = (tasks ?? []).filter((t) => t.status === "open" && t.owner === e.name);
    facts.push(["Projects", pj.length ? list(pj, KINDS[1]!) : <span className="dim">None</span>],
      ["Owns", !tasks ? "…" : owns.length ? lines(owns.map((t) => {
        const late = laneOf(t, now) === "overdue";
        return (
          <>
            <EntryLink k={KINDS[0]!} name={t.id}>{t.text}</EntryLink>
            <span className={late ? "st2 late" : "st2 dim"}>{late ? "Overdue" : t.deadline ? `Due ${low(dueLabel(t, now))}` : "No deadline"}</span>
          </>
        );
      })) : <span className="dim">No open commitments</span>]);
  }
  if (k.seg === "projects") {
    const owner = (e.links ?? []).find((l) => l.rel === "owner" && l.kind === "person");
    const parent = (e.links ?? []).find((l) => l.rel === "part_of" && l.text === `${e.name} is part of ${l.name}`);
    const ppl = links(["member", "client"], "people");
    const assets = links(["part_of", "owner"], "assets");
    const cs = (tasks ?? []).filter((t) => t.project === e.name && t.status !== "dropped");
    const agents = [...new Map(cs.filter((t) => t.status === "open").map(ownerActor).filter((a) => a.kind === "agent")
      .map((a) => [a.key, a])).values()];
    if (owner) facts.push(["Owner", <Who a={person(owner.name)} />]);
    if (parent) facts.push(["Part of", <EntryLink k={KINDS[1]!} name={parent.name} />]);
    if (cs.length) {
      const dn = cs.filter((t) => t.status === "done").length;
      facts.push(["Done", <><span className="eprog"><i style={{ width: `${(dn / cs.length) * 100}%` }} /></span>{dn} of {cs.length} commitments</>]);
    }
    facts.push(["People", ppl.length ? list(ppl, KINDS[2]!) : <span className="dim">None</span>]);
    if (agents.length) facts.push(["Agents", lines(agents.map((a) => <Who a={a} />))]);
    if (assets.length) facts.push(["Assets", list(assets, kindOf("assets")!)]);
  }
  if (k.seg === "assets") {
    if (e.url) {
      facts.push(["Where", /^https?:\/\//i.test(e.url) ? (
        <>
          <a href={e.url} target="_blank" rel="noreferrer">{e.url.replace(/^https?:\/\//i, "")}</a>
          <button type="button" className="cpy" onClick={() => void copy(e.url!, "link")}>Copy</button>
        </>
      ) : e.url]);
    }
    const pj = links(["part_of"], "projects");
    if (pj.length) facts.push(["Part of", list(pj, KINDS[1]!)]);
  }
  const [what, why] = k.seg === "decisions" ? splitWhy(e.note) : [e.note, ""];
  if (k.seg === "decisions" && row) {
    if (row.owner) facts.push(["Saved by", <Who a={person(row.owner)} />]);
    facts.push(["Affects", <Affects r={row as Ruling} lines />], ["Read by", <Readers id={row.id} name={e.name} ns="decisions" />]);
  }
  if (k.seg === "rules" && row) facts.push(["For", <Affects r={row as Ruling} lines />], ["Read by", <Readers id={row.id} name={e.name} ns="preferences" />]);
  for (const [f, spec] of Object.entries(k.def?.fields ?? {})) facts.push([fieldLabel(f), <FieldValue f={spec} v={e.fields?.[f]} world={w} />]);
  if (rulings.length) {
    facts.push(["Affected by", lines(rulings.map((r) => <EntryLink k={KINDS[r.id.startsWith("decisions.") ? 3 : 4]!} name={r.name} />))]);
  }
  const history = e.history ?? [];
  const last = history.at(-1);
  return {
    title: e.name,
    kindLine: cap(k.one),
    face: k.seg === "people" ? person(e.name) : undefined,
    note: what || undefined,
    why: why || undefined,
    facts,
    askId: row?.id ?? `${k.ns}:${e.name}`,
    source: last ? actorOf(last.who, last.by) : row ? changer(row) : undefined,
    updated: e.updated ?? row?.updated,
    // it went through a card: your yes is its own row, above the change it let in
    lines: history.flatMap((h, i) => {
      const change: Line = { key: `${i}`, actor: actorOf(h.who, h.by), at: h.when, what: h.what === "created" ? "Added" : "Changed", was: h.was };
      return h.card_id ? [{ key: `${i}y`, actor: YOU, at: h.when, what: "You said yes" }, change] : [change];
    }),
  };
}

// ── the parts both views draw ──
function Facts({ facts }: { facts: Fact[] }) {
  return <dl className="fx">{facts.map(([dt, dd]) => <Fragment key={dt}><dt>{dt}</dt><dd>{dd}</dd></Fragment>)}</dl>;
}

function History({ lines: ls, now, n }: { lines: Line[]; now: number; n?: number }) {
  if (!ls.length) return <p className="dim nf2">Ken kept no history for it.</p>;
  return (
    <ol className="hi">
      {ls.slice(0, n).map((l) => (
        <li key={l.key}>
          <Face actor={l.actor} size={20} />
          <span>
            {l.actor.kind !== "you" && <><b>{l.actor.name}</b> · </>}{l.what}
            {l.was && <span className="df">Was <s>{l.was}</s></span>}
          </span>
          {l.at && <time>{when(l.at, now)}</time>}
        </li>
      ))}
    </ol>
  );
}

/** The line under the title: the state that matters. Overdue in red; done, once its deadline passed. */
function status(m: Model, done: boolean, now: number): ReactNode {
  const t = m.task;
  if (!t) return null;
  if (t.status === "dropped") return <p className="sl dim">Dropped.</p>;
  if (deadlineLane(t.deadline, now) !== "overdue") return null;
  const due = low(dueLabel(t, now));
  return done ? <p className="sl ok"><Icon name="check" /><span>Done · it was due {due}</span></p>
    : t.status === "open" ? <p className="sl late">Overdue · it was due {due}</p> : null;
}

/** A card about this entry waits on Home: a pointer, not an answer. The one blue surface here. */
function Waits({ card }: { card?: Card }) {
  if (!card) return null;
  return (
    <p className="wn">
      <span>{card.who && card.who !== "owner" ? `${card.who} proposes a change to it.` : "Ken asks about it."}</span>
      <Link to="/">Answer on Home</Link>
    </p>
  );
}

// ── the page ──
export function EntryPage() {
  const { kind, key = "" } = useParams();
  const world = useWorld();
  const k = kindOf(kind, world.data);                 // a kind an agent defined comes with the world
  if (!k && !world.data) {
    return world.isError ? <State retry={() => void world.refetch()}>Could not load the ledger.</State> : <State>Loading…</State>;
  }
  if (!k) return <Navigate to="/ledger" replace />;
  return <EntryView k={k} name={key} />;
}

function EntryView({ k, name }: { k: Kind; name: string }) {
  const [now] = useState(() => Date.now());
  const got = useEntry(k, name, now);
  const listed = KINDS.includes(k) || !!k.def;
  const crumb = (title?: string) => (
    <nav className="crumb" aria-label="Where you are">
      <Link to="/ledger">Ledger</Link>
      {listed && <><i>/</i><Link to={`/ledger/${k.seg}`}>{k.label}</Link></>}
      {title && <><i>/</i><span aria-current="page">{title}</span></>}
    </nav>
  );
  if (!got.m) {
    return (
      <div className="ent">
        {crumb()}
        <div className="eg">
          <section className="ehd">
            {got.pending ? <State>Loading…</State> : got.failed ? <State retry={got.failed}>Could not load it.</State> : (
              <p className="nf"><b>This entry is not in the ledger.</b>{got.missing}</p>
            )}
          </section>
        </div>
      </div>
    );
  }
  const m = got.m;
  return (
    <div className="ent">
      {crumb(m.title)}
      <div className="eg">
        <section className="ehd">
          <Head m={m} now={now} />
        </section>
        <aside className="esd" aria-label="Facts">
          <Facts facts={[...m.facts, ...(m.source ? [["Source", <Who a={m.source} />] as Fact] : []),
            ["Updated", m.updated ? when(m.updated, now) : <span className="dim">Not known</span>]]} />
        </aside>
        <section className="ehs" aria-labelledby="h-hist">
          <h2 id="h-hist">History</h2>
          {m.lines ? <History lines={m.lines} now={now} /> : <State>Loading the history…</State>}
          {m.more && <p className="dim nf2">Older changes are not listed.</p>}
        </section>
      </div>
    </div>
  );
}

/** The head of the page: the kind, the title, what it is, its state, its why, a card that waits, the actions. */
function Head({ m, now }: { m: Model; now: number }) {
  const { done, tick } = useDone();
  const waiting = useWaiting(m.title, m.task?.id);
  return (
    <>
      <p className="kl">{m.kindLine}</p>
      <h1>{m.face && <Face actor={m.face} size={28} />}{m.title}</h1>
      {m.note && <p className="ds">{m.note}</p>}
      {status(m, !!m.task && done(m.task), now)}
      {m.why && <p className="ewhy"><span>Why</span><span>{m.why}</span></p>}
      <Waits card={waiting} />
      {m.task ? <Actions t={m.task} waiting={!!waiting} done={done(m.task)} onTick={tick} /> : (
        <div className="eacts"><Link className="btn" to={`/ask?about=${encodeURIComponent(m.askId)}`}>Ask about this</Link></div>
      )}
    </>
  );
}

/** A commitment's own edits. After Mark done the actions stay where they are, off: a click never moves them. */
function Actions({ t, waiting, done, onTick }: { t: Task; waiting: boolean; done: boolean; onTick: (t: Task) => void }) {
  const [form, setForm] = useState<"date" | "owner" | null>(null);
  const [warn, setWarn] = useState(false);
  const dateBtn = useRef<HTMLButtonElement>(null);
  const ownerBtn = useRef<HTMLButtonElement>(null);
  const doneBtn = useRef<HTMLButtonElement>(null);
  const open = t.status === "open" && !done;
  const close = (f: "date" | "owner") => {
    setForm(null);
    (f === "date" ? dateBtn : ownerBtn).current?.focus();
  };
  const toggle = (f: "date" | "owner") => {
    if (form === f) return close(f);
    setForm(f);
    setWarn(false);
  };
  const markDone = () => {
    if (waiting && !warn) return setWarn(true);     // a question about it still waits: say so first
    setWarn(false);
    onTick(t);
  };
  return (
    <>
      <div className={form ? "eacts dim" : "eacts"}>
        <Link className="btn" to={`/ask?about=${encodeURIComponent(t.id)}`}>Ask about this</Link>
        {(t.status === "open" || done) && (
          <>
            <button ref={doneBtn} type="button" className={form ? "btn" : "btn pri"} disabled={!open} onClick={markDone}>
              {done ? "Done" : "Mark done"}
            </button>
            <button ref={dateBtn} type="button" className="btn" disabled={!open} aria-expanded={form === "date"} onClick={() => toggle("date")}>
              Change deadline
            </button>
            <button ref={ownerBtn} type="button" className="btn" disabled={!open} aria-expanded={form === "owner"} onClick={() => toggle("owner")}>
              Reassign
            </button>
          </>
        )}
      </div>
      {warn && (
        <p className="msg" role="alert">
          A question about this still waits on Home.
          <Link className="btn" to="/">Answer it first</Link>
          <button type="button" className="btn" onClick={markDone}>Mark done anyway</button>
          <button type="button" className="btn" onClick={() => (setWarn(false), doneBtn.current?.focus())}>Cancel</button>
        </p>
      )}
      {form === "date" && <DeadlineForm t={t} onClose={() => close("date")} />}
      {form === "owner" && <OwnerForm t={t} onClose={() => close("owner")} />}
    </>
  );
}

/** Your own edit. Only the outcome `ok` counts as done; queued and pending say what happens next. Any
 *  other outcome keeps the form open with the engine's own reason. */
function useEdit(onClose: () => void) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const run = (p: Promise<{ outcome: string; text?: string }>, ok: string, said: string) => {
    setBusy(true);
    setErr("");
    p.then((r) => {
      if (r.outcome === ok) toast(said);
      else if (r.outcome === "queued") toast("Ken saves it when its engine runs.");
      else if (r.outcome === "pending") toast("Ken asks you first: see Home.");
      else throw new Error(r.text || r.outcome);
      onClose();
    }).catch((e: Error) => setErr(`Ken did not take it: ${e.message}`))
      .finally(() => {
        setBusy(false);
        void qc.invalidateQueries({ queryKey: ["tasks"] });
        void qc.invalidateQueries({ queryKey: ["changes"] });
      });
  };
  return { busy, err, setErr, run };
}

/** Save and Cancel, and the reason above them when Ken did not take it. No `onSave`: Save submits its form. */
export function Buttons({ busy, ok, err, onSave, onCancel }: { busy: boolean; ok: boolean; err: string; onSave?: () => void; onCancel: () => void }) {
  return (
    <>
      {err && <p className="perr" role="alert">{err}</p>}
      <div className="fbtn">
        <button type={onSave ? "button" : "submit"} className="btn pri" disabled={busy || !ok} onClick={onSave}>Save</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </>
  );
}

/** Esc closes a form in place, as Cancel does. */
const esc = (onClose: () => void) => (e: KeyboardEvent) => {
  if (e.key !== "Escape") return;
  e.stopPropagation();
  onClose();
};

function DeadlineForm({ t, onClose }: { t: Task; onClose: () => void }) {
  const [today] = useState(() => dayKey(Date.now()));
  const [date, setDate] = useState(t.deadline?.slice(0, 10) ?? "");
  const [time, setTime] = useState(t.deadline && !dateOnly(t.deadline) ? t.deadline.slice(11, 16) : "");
  const { busy, err, setErr, run } = useEdit(onClose);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <form className="frm" aria-label="Change the deadline" noValidate onKeyDown={esc(onClose)} onSubmit={(e) => {
      e.preventDefault();
      if (!date) return setErr("Pick a date.");
      if (date < today) return setErr("Pick today or a later date.");
      run(ledger.reschedule(t.id, time ? `${date}T${time}` : date), "rescheduled", `Deadline moved to ${dayLabel(parseLocal(date), Date.now())}`);
    }}>
      <label>New deadline<input ref={first} type="date" value={date} min={today} required onChange={(e) => setDate(e.target.value)} /></label>
      <label>Time, if any<input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
      <span className="sp" />
      <Buttons busy={busy} ok err={err} onCancel={onClose} />
    </form>
  );
}

function OwnerForm({ t, onClose }: { t: Task; onClose: () => void }) {
  const world = useWorld();
  const agents = useAgents().data ?? [];
  const tasks = useTasks().data?.tasks ?? [];
  const now = t.owner ?? "me";
  const [who, setWho] = useState(now);
  const { busy, err, run } = useEdit(onClose);
  const set = useRef<HTMLFieldSetElement>(null);
  useEffect(() => set.current?.querySelector<HTMLInputElement>("input:checked")?.focus(), []);
  const bots = [...new Set([...agents.filter((a) => !a.revoked).map((a) => a.id),
    ...tasks.filter((x) => x.owner_type === "agent").map((x) => x.owner!)])].sort();
  const all: [string, Actor][] = [["me", YOU], ...(world.data?.people ?? []).map((p): [string, Actor] => [p.name, person(p.name)]),
    ...bots.map((a): [string, Actor] => [a, { key: `agent:${a}`, kind: "agent", name: a }])];
  return (
    <form className="frm" aria-label="Reassign" onKeyDown={esc(onClose)} onSubmit={(e) => {
      e.preventDefault();
      run(ledger.assign(t.id, who), "assigned", who === "me" ? "It is yours now" : `Given to ${who}`);
    }}>
      <fieldset ref={set}>
        <legend>New owner</legend>
        {all.map(([v, a]) => (
          <label key={v} className="own">
            <input type="radio" name="owner" value={v} checked={who === v} onChange={() => setWho(v)} />
            <Face actor={a} size={20} />{a.name}
          </label>
        ))}
      </fieldset>
      <span className="sp" />
      <Buttons busy={busy} ok={who !== now} err={err} onCancel={onClose} />
    </form>
  );
}

// ── the peek: names of entries open it, on the Ledger and on an entry page. A link in it opens that entry in it,
// with Back. Cmd/Ctrl-click or a middle click still opens the full page (EntryLink). ──
interface At { k: Kind; key: string }

/** The row that opened the peek stays marked; its link is the current one. */
function mark(el: HTMLElement | null, on: boolean) {
  el?.closest("tr, li")?.toggleAttribute("data-pk", on);
  if (on) el?.setAttribute("aria-current", "true");
  else el?.removeAttribute("aria-current");
}

export function EntryPeek({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<At[]>([]);
  const [shown, setShown] = useState<At | null>(null);     // kept while the panel closes
  const from = useRef<HTMLElement | null>(null);
  const { pathname } = useLocation();
  const page = useMemo(() => ({
    open: (k: Kind, key: string, el: HTMLElement) => {
      mark(from.current, false);
      from.current = el;
      mark(el, true);
      setStack([{ k, key }]);
      setShown({ k, key });
    },
  }), []);
  const inside = useMemo(() => ({
    open: (k: Kind, key: string) => {
      setStack((s) => [...s, { k, key }]);
      setShown({ k, key });
    },
  }), []);
  const close = () => {
    mark(from.current, false);
    setStack([]);
  };
  const [path, setPath] = useState(pathname);
  if (path !== pathname) {       // another page, or the full page of this entry: the panel closes
    setPath(pathname);
    setStack([]);
  }
  useEffect(() => mark(from.current, false), [pathname]);
  const back = () => {
    const rest = stack.slice(0, -1);
    setStack(rest);
    setShown(rest.at(-1) ?? null);
  };
  return (
    <PeekLinks.Provider value={page}>
      {children}
      {shown && (
        <PeekLinks.Provider value={inside}>
          <EntryPanel at={shown} open={stack.length > 0} back={stack.length > 1} onBack={back} onClose={close} returnTo={() => from.current} />
        </PeekLinks.Provider>
      )}
    </PeekLinks.Provider>
  );
}

function EntryPanel({ at, open, back, onBack, onClose, returnTo }:
  { at: At; open: boolean; back: boolean; onBack: () => void; onClose: () => void; returnTo: () => HTMLElement | null }) {
  const [now] = useState(() => Date.now());
  const got = useEntry(at.k, at.key, now);
  const m = got.m;
  const { done } = useDone();
  const waiting = useWaiting(m?.title ?? "", m?.task?.id);
  const more = (m?.lines?.length ?? 0) - 3;
  return (
    <Peek open={open} onOpenChange={(o) => !o && onClose()} returnTo={returnTo}
      title={m?.title ?? (got.missing ? "Not in the ledger" : "…")}
      kicker={back ? <button type="button" className="lnk in" onClick={onBack}><Icon name="back" />Back</button> : m?.kindLine ?? at.k.label}
      footer={m && (
        <>
          <Link className="pfull" to={entryPath(at.k, at.key)}>Open the full page</Link>
          <span className="dim">
            {[m.source && `${m.source.name} added it`, m.updated && `updated ${low(when(m.updated, now))}`].filter(Boolean).join(" · ")}
          </span>
        </>
      )}>
      {!m ? (got.pending ? <State>Loading…</State> : got.failed ? <State retry={got.failed}>Could not load it.</State> : <p className="dim">{got.missing}</p>) : (
        <>
          {(back || m.note) && (
            <div className="pkd">
              {back && <p className="kl">{m.kindLine}</p>}
              {m.note && <p className="ds">{m.note}</p>}
            </div>
          )}
          {status(m, !!m.task && done(m.task), now)}
          {m.why && <p className="ewhy"><span>Why</span><span>{m.why}</span></p>}
          <Waits card={waiting} />
          <Facts facts={m.facts} />
          <div>
            <h3>Last changes</h3>
            {m.lines ? <History lines={m.lines} now={now} n={3} /> : <State>Loading…</State>}
            {more > 0 && <p className="dim nf2">{more} more on the full page</p>}
          </div>
        </>
      )}
    </Peek>
  );
}
