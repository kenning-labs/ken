// An entry page: the header, the light actions ("Ask about this" first), the key facts and the History. It
// shows; Home asks. A commitment also has your own edits: Mark done, and Change deadline and Reassign in the
// peek, so the page never moves.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import { type Change, api } from "../api";
import { YOU, actorOf, cardLabel } from "../home/model";
import { type Actor, Face, Icon, Peek, State, toast } from "../parts";
import { dateOnly, dayLabel, hm, parseLocal, shortDate } from "../time";
import { type Entry, type Kind, KINDS, type Link as Lk, type Row, type Ruling, type Task, type World, affecting,
  changer, deadlineLane, dueLabel, entryPath, fieldLabel, kindOf, kindOfNoun, laneOf, ledger, ownerActor, person, splitWhy } from "./data";
import { Affects, FieldValue, Readers, useAgents, useDone, useTasks, useWorld } from "./shared";

export function EntryPage() {
  const { kind, key = "" } = useParams();
  const world = useWorld();
  const k = kindOf(kind, world.data);                 // a kind an agent defined comes with the world
  if (!k && !world.data) {
    return world.isError ? <State retry={() => void world.refetch()}>Could not load the ledger.</State> : <State>Loading…</State>;
  }
  if (!k) return <Navigate to="/ledger" replace />;
  return k.seg === "commitments" ? <CommitmentEntry id={key} /> : <RecordEntry k={k} name={key} />;
}

const when = (iso: string, now: number) => {
  const m = parseLocal(iso);
  return `${dayLabel(m, now)}, ${hm(m)}`;
};
const named = (a: Actor) => (a.kind === "you" ? "you" : a.name);

function Back({ k }: { k: Kind }) {
  const listed = KINDS.includes(k) || !!k.def;
  return <Link className="back" to={listed ? `/ledger/${k.seg}` : "/ledger"}><Icon name="back" />{listed ? k.label : "Ledger"}</Link>;
}

function Head({ k, name, note, face, children }: { k: Kind; name: string; note?: string; face?: Actor; children?: ReactNode }) {
  return (
    <div className="eh">
      {face ? <Face actor={face} size={56} /> : <span className="ktile"><Icon name={k.icon} /></span>}
      <div className="x">
        <h1>{name}</h1>
        {note && <p className="note">{note}</p>}
        {children}
      </div>
    </div>
  );
}

function AskAbout({ id, children }: { id: string; children?: ReactNode }) {
  return (
    <div className="eacts">
      <Link className="btn" to={`/ask?about=${encodeURIComponent(id)}`}><Icon name="chat" />Ask about this</Link>
      {children}
    </div>
  );
}

/** A card about this entry waits on Home: a pointer, not an answer. */
function Waiting({ name }: { name: string }) {
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const c = cards.data?.find((x) => cardLabel(x).toLowerCase() === name.toLowerCase());
  if (!c) return null;
  const who = c.who && c.who !== "owner" ? `${c.who} proposes a change.` : "Ken asks about this.";
  return <p className="pendn"><Icon name="inbox" />{who} <Link to="/">It waits for you on Home.</Link></p>;
}

function Facts({ items }: { items: [string, ReactNode, boolean?][] }) {
  return (
    <dl className="facts card">
      {items.map(([dt, dd, wide]) => <div key={dt} className={wide ? "w" : undefined}><dt>{dt}</dt><dd>{dd}</dd></div>)}
    </dl>
  );
}

const Who = ({ a }: { a: Actor }) => <span className="who"><Face actor={a} size={24} /><span>{a.name}</span></span>;

function LinkChips({ links, k }: { links: Lk[]; k: Kind }) {
  return (
    <span className="chips">
      {links.map((x) => (
        <Link key={`${x.rel}:${x.name}`} className={`chip${k.seg === "people" ? " p" : ""}`} to={entryPath(k, x.name)}>
          {k.seg === "people" ? <Face actor={person(x.name)} size={20} /> : <Icon name={k.icon} />}<span>{x.name}</span>
        </Link>
      ))}
    </span>
  );
}

function TaskChips({ tasks }: { tasks: Task[] }) {
  return (
    <span className="chips">
      {tasks.map((t) => (
        <Link key={t.id} className="chip" to={entryPath(KINDS[0]!, t.id)}><Icon name="commitment" /><span>{t.text}</span></Link>
      ))}
    </span>
  );
}

function RulingChips({ rs }: { rs: Ruling[] }) {
  return (
    <span className="chips">
      {rs.map((r) => {
        const k = KINDS[r.id.startsWith("decisions.") ? 3 : 4]!;
        return <Link key={r.id} className="chip" to={entryPath(k, r.name)}><Icon name={k.icon} /><span>{r.name}</span></Link>;
      })}
    </span>
  );
}

/** One row of History: a face, what happened, an optional line under it, when. */
interface Line { key: string; actor: Actor; title: string; sub?: string; at: string | null }
function History({ lines, now, more }: { lines: Line[]; now: number; more?: boolean }) {
  return (
    <>
      <h2 className="sec">History</h2>
      {lines.length ? (
        <ol className="vt">
          {lines.map((l) => (
            <li key={l.key}>
              <Face actor={l.actor} size={36} />
              <span className="x"><b>{l.title}</b>{l.sub && <small>{l.sub}</small>}</span>
              {l.at && <time>{when(l.at, now)}</time>}
            </li>
          ))}
        </ol>
      ) : <p className="dim">Ken kept no history for it.</p>}
      {more && <p className="dim">Older changes are not listed.</p>}
    </>
  );
}

// ── a record: a project, a person, a decision, a rule, an asset or a fact ──
const pick = (w: World | undefined, k: Kind, name: string): (Row & Partial<World["projects"][number] & Ruling>) | undefined => {
  if (!w) return undefined;
  const rows: Row[] = k.def ? k.def.rows : k.seg === "projects" ? w.projects : k.seg === "people" ? w.people
    : k.seg === "assets" ? w.assets : k.seg === "decisions" ? w.decisions : k.seg === "rules" ? w.preferences : [];
  return rows.find((r) => r.name === name);
};

function RecordEntry({ k, name }: { k: Kind; name: string }) {
  const noun = k.seg === "rules" ? "preference" : k.one;
  const entry = useQuery({ queryKey: ["entry", noun, name], queryFn: () => ledger.entry(name, noun) });
  const world = useWorld();
  const tasks = useTasks().data?.tasks;
  const [now] = useState(() => Date.now());
  if (entry.isPending) return <><Back k={k} /><State>Loading {name}…</State></>;
  if (entry.isError) return <><Back k={k} /><State retry={() => void entry.refetch()}>Could not load {name}.</State></>;
  if (!entry.data.known) {
    return (
      <>
        <Back k={k} />
        <Head k={k} name={name} note={`Ken holds no ${k.one} with this name. It may have been renamed or forgotten.`} />
      </>
    );
  }
  const e: Entry = entry.data;
  const row = pick(world.data, k, e.name);
  const by = row ? changer(row) : actorOf(e.history?.[0]?.who, e.history?.[0]?.by);
  const updated = e.updated ?? row?.updated;
  const rulings = affecting(world.data, e.name, noun);
  const links = (rel: string[], ns: string) => (e.links ?? []).filter((l) => rel.includes(l.rel) && kindOfNoun(l.kind)?.seg === ns)
    .map((l) => ({ name: l.name, rel: l.rel, text: l.text }));
  const facts: [string, ReactNode, boolean?][] = [];
  const owns = (tasks ?? []).filter((t) => t.status === "open" && t.owner === e.name);
  const onIt = (tasks ?? []).filter((t) => t.project === e.name && t.status !== "dropped");

  if (k.seg === "people") {
    const pj = links(["member", "owner", "client"], "projects");
    facts.push(["Projects", pj.length ? <LinkChips links={pj} k={KINDS[1]!} /> : "None", true],
      ["Owns", !tasks ? "…" : owns.length ? <TaskChips tasks={owns} /> : "No open commitments", true]);
  }
  if (k.seg === "projects") {
    const owner = (e.links ?? []).find((l) => l.rel === "owner" && l.kind === "person");
    const ppl = links(["member", "client"], "people");
    const parent = (e.links ?? []).find((l) => l.rel === "part_of" && l.text === `${e.name} is part of ${l.name}`);
    if (owner) facts.push(["Owner", <Link className="who" to={entryPath(KINDS[2]!, owner.name)}><Face actor={person(owner.name)} size={24} /><span>{owner.name}</span></Link>]);
    if (parent) facts.push(["Part of", <LinkChips links={[{ ...parent }]} k={KINDS[1]!} />]);
    facts.push(["People", ppl.length ? <LinkChips links={ppl} k={KINDS[2]!} /> : "None", true]);
    const assets = links(["part_of", "owner"], "assets");
    if (assets.length) facts.push(["Assets", <LinkChips links={assets} k={kindOf("assets")!} />, true]);
  }
  if (k.seg === "assets") {
    if (e.url) facts.push(["Link", /^https?:\/\//i.test(e.url) ? <a href={e.url} target="_blank" rel="noreferrer">{e.url}</a> : e.url, true]);
    const pj = links(["part_of"], "projects");
    if (pj.length) facts.push(["Part of", <LinkChips links={pj} k={KINDS[1]!} />]);
  }
  const [what, why] = k.seg === "decisions" ? splitWhy(e.note) : [e.note, ""];
  if (k.seg === "decisions" && row) {
    if (row.owner) facts.push(["Decided by", <Link className="who" to={entryPath(KINDS[2]!, row.owner)}><Face actor={person(row.owner)} size={24} /><span>{row.owner}</span></Link>]);
    if (why) facts.push(["Why", why]);
    facts.push(["Affects", <Affects r={row as Ruling} />, true], ["Read by", <Readers id={row.id} name={e.name} ns="decisions" />, true]);
  }
  if (k.seg === "rules" && row) facts.push(["For", <Affects r={row as Ruling} />, true], ["Read by", <Readers id={row.id} name={e.name} ns="preferences" />, true]);
  for (const [f, spec] of Object.entries(k.def?.fields ?? {})) {
    facts.push([fieldLabel(f), <FieldValue f={spec} v={e.fields?.[f]} world={world.data} />, spec.type === "text"]);
  }
  if (rulings.length) facts.push(["Affected by", <RulingChips rs={rulings} />, true]);
  facts.push(["Changed by", <Who a={by} />], ["Updated", updated ? when(updated, now) : "Not known"]);

  const counts = k.seg === "projects" ? [
    [KINDS[0]!, onIt.length, "commitment", "commitments"],
    [KINDS[3]!, rulings.filter((r) => r.id.startsWith("decisions.")).length, "decision", "decisions"],
    [KINDS[4]!, rulings.filter((r) => r.id.startsWith("preferences.")).length, "rule", "rules"],
    [KINDS[2]!, links(["member", "client", "owner"], "people").length, "person", "people"],
  ] as const : null;

  return (
    <>
      <Back k={k} />
      <Head k={k} name={e.name} note={what} face={k.seg === "people" ? person(e.name) : undefined} />
      {counts && (
        <nav className="cnts" aria-label={`In ${e.name}`}>
          {counts.map(([x, n, one, many]) => (
            <Link key={x.seg} to={`/ledger/${x.seg}`}><Icon name={x.icon} /><span><b>{n}</b> {n === 1 ? one : many}</span></Link>
          ))}
        </nav>
      )}
      <AskAbout id={row?.id ?? `${k.ns}:${e.name}`} />
      <Waiting name={e.name} />
      <Facts items={facts} />
      <History now={now} lines={(e.history ?? []).flatMap((h, i) => {
        const a = actorOf(h.who, h.by);
        const change: Line = { key: `${i}`, actor: a, at: h.when, title: `${h.what === "created" ? "Added" : "Changed"} by ${named(a)}`,
          sub: h.was ? `Was: ${h.was}` : undefined };
        // it went through a card: your yes is its own row, above the change it let in
        return h.card_id ? [{ key: `${i}y`, actor: YOU, at: h.when, title: "You said yes" }, change] : [change];
      })} />
    </>
  );
}

// ── a commitment ──
const VERB: Record<string, string> = {
  created: "Added", done: "Marked done", dropped: "Dropped", rescheduled: "Deadline moved", assigned: "Owner changed",
  linked: "Linked", unlinked: "Unlinked", updated: "Changed",
};

function CommitmentEntry({ id }: { id: string }) {
  const tasks = useTasks();
  const { done, tick } = useDone();
  const [now] = useState(() => Date.now());
  const [form, setForm] = useState<"date" | "owner" | null>(null);
  const t = tasks.data?.tasks.find((x) => x.id === id);
  const k = KINDS[0]!;
  // the commitment's own rows since it was added, and the card answers that went with them
  const changes = useQuery({
    queryKey: ["changes", "task", id, t?.created],
    queryFn: () => api.changes(t!.created!.slice(0, 10)),
    enabled: !!t?.created,
  });
  if (tasks.isPending) return <><Back k={k} /><State>Loading the commitment…</State></>;
  if (tasks.isError) return <><Back k={k} /><State retry={() => void tasks.refetch()}>Could not load the commitment.</State></>;
  if (!t) return <><Back k={k} /><Head k={k} name="Not found" note="Ken holds no commitment with this id, or it closed long ago." /></>;

  const isDone = done(t);
  const lane = laneOf(t, now);
  const owner = ownerActor(t);
  const deadline = dueLabel(t, now);
  const wasLate = deadlineLane(t.deadline, now) === "overdue";   // the deadline passed: the line under the title stays
  const late = t.status === "open" && wasLate && !isDone;
  const open = t.status === "open" && !isDone;
  const mine = (changes.data?.changes ?? []).filter((c) => c.task_id === id);
  const cards = new Set(mine.map((c) => c.card_id).filter(Boolean));
  const rows: Change[] = (changes.data?.changes ?? []).filter((c) => c.task_id === id || (c.change === "answered" && cards.has(c.card_id)));
  const lines: Line[] = rows.map((c, i) => {
    const a = actorOf(c.who, c.by);
    return {
      key: String(i), actor: a, at: c.at,
      title: c.change === "answered" ? `You said ${c.answer === "no" ? "no" : "yes"}` : `${VERB[c.change] ?? "Changed"} by ${named(a)}`,
    };
  });
  const status = isDone ? "Done" : t.status === "dropped" ? "Dropped" : late ? "Overdue" : lane === "today" ? "Due today"
    : lane === "this week" ? "Due this week" : "Open";

  return (
    <>
      <Back k={k} />
      <Head k={k} name={t.text}>
        {wasLate && (isDone ? <p className="stl dim"><Icon name="check" />Done. It was due {deadline}.</p>
          : t.status === "open" && <p className="stl latei"><Icon name="alert" />Overdue. It was due {deadline}.</p>)}
      </Head>
      <AskAbout id={t.id}>
        {(t.status === "open" || isDone) && (
          // after Mark done the actions stay where they are, off: a click never moves the page
          <>
            <span className="vr" aria-hidden="true" />
            <button type="button" className="lnk" disabled={!open} onClick={() => tick(t)}><Icon name="check" />{isDone ? "Done" : "Mark done"}</button>
            <button type="button" className="lnk" disabled={!open} aria-haspopup="dialog" onClick={() => setForm("date")}>Change deadline</button>
            <button type="button" className="lnk" disabled={!open} aria-haspopup="dialog" onClick={() => setForm("owner")}>Reassign</button>
          </>
        )}
      </AskAbout>
      <Waiting name={t.text} />
      <Facts items={[
        ["Owner", <Who a={owner} />],
        ["Deadline", late ? <span className="latei"><Icon name="alert" />{deadline}</span>
          : deadline ? `${deadline}${t.slot ? ` · slot ${dayLabel(parseLocal(t.slot.start), now)}, ${hm(parseLocal(t.slot.start))}` : ""}` : "None"],
        ["Status", status],
        ["Part of", t.project ? <LinkChips links={[{ name: t.project, rel: "", text: "" }]} k={KINDS[1]!} /> : "No project"],
        ...(t.depends_on?.length ? [["Waits on", <TaskChips tasks={t.depends_on as Task[]} />, true] as [string, ReactNode, boolean]] : []),
        ["Added", t.created ? when(t.created, now) : "Not known"],
      ]} />
      {changes.isPending ? <><h2 className="sec">History</h2><State>Loading the history…</State></>
        : <History lines={lines} now={now} more={changes.data?.more} />}
      <DeadlineForm t={t} open={form === "date"} onClose={() => setForm(null)} />
      <OwnerForm t={t} open={form === "owner"} onClose={() => setForm(null)} />
    </>
  );
}

/** Your own edit. Only the outcome `ok` counts as done; queued and pending say what happens next. Any
 *  other outcome keeps the panel open with the engine's own reason. */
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
  return { busy, err, run };
}

export function Buttons({ busy, ok, err, onSave, onCancel }: { busy: boolean; ok: boolean; err: string; onSave: () => void; onCancel: () => void }) {
  return (
    <>
      {err && <p className="perr" role="alert">{err}</p>}
      <div className="fbtn">
        <button type="button" className="btn pri" disabled={busy || !ok} onClick={onSave}>Save</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </>
  );
}

function DeadlineForm({ t, open, onClose }: { t: Task; open: boolean; onClose: () => void }) {
  const [date, setDate] = useState(t.deadline?.slice(0, 10) ?? "");
  const [time, setTime] = useState(t.deadline && !dateOnly(t.deadline) ? t.deadline.slice(11, 16) : "");
  const { busy, err, run } = useEdit(onClose);
  return (
    <Peek open={open} onOpenChange={(o) => !o && onClose()} kicker={t.text} title="Change deadline">
      <label className="fld">By which day<input className="field" type="date" value={date} required onChange={(e) => setDate(e.target.value)} /></label>
      <label className="fld">By what time (optional)<input className="field" type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
      <Buttons busy={busy} ok={!!date} err={err} onCancel={onClose}
        onSave={() => run(ledger.reschedule(t.id, time ? `${date}T${time}` : date), "rescheduled", `Deadline moved to ${shortDate(parseLocal(date))}`)} />
    </Peek>
  );
}

function OwnerForm({ t, open, onClose }: { t: Task; open: boolean; onClose: () => void }) {
  const world = useWorld();
  const agents = useAgents().data ?? [];
  const tasks = useTasks().data?.tasks ?? [];
  const [who, setWho] = useState("");
  const { busy, err, run } = useEdit(onClose);
  const people = (world.data?.people ?? []).map((p) => p.name);
  const bots = [...new Set([...agents.filter((a) => !a.revoked).map((a) => a.id),
    ...tasks.filter((x) => x.owner_type === "agent").map((x) => x.owner!)])].sort();
  const name = who === "me" ? "you" : who;
  return (
    <Peek open={open} onOpenChange={(o) => !o && onClose()} kicker={t.text} title="Reassign">
      <p className="note">Now: <b>{ownerActor(t).name}</b></p>
      <label className="fld">
        Give it to
        <span className="sel">
          <select value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="" disabled>Choose a person or an agent</option>
            {t.owner && <option value="me">You</option>}
            {people.length > 0 && <optgroup label="People">{people.map((p) => <option key={p} value={p}>{p}</option>)}</optgroup>}
            {bots.length > 0 && <optgroup label="Agents">{bots.map((a) => <option key={a} value={a}>{a}</option>)}</optgroup>}
          </select>
        </span>
      </label>
      <Buttons busy={busy} ok={!!who} err={err} onCancel={onClose}
        onSave={() => run(ledger.assign(t.id, who), "assigned", who === "me" ? "It is yours now" : `Given to ${name}`)} />
    </Peek>
  );
}
