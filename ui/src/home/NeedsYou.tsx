// Needs you: the one place that asks, one card at a time, on the one surface of the page. Every card of this
// visit sits in one grid cell, stacked; the cell is as tall as the front card. A card has one of five heights
// (STEPS): the first that holds it, so a short card is never stretched to a long one and the answers stay in
// place from card to card of one height. A card longer than the last height fades out, and its Why? reads
// Show all (the peek holds the whole card). The answered card stays in the cell, hidden, until the page
// reloads. One template for every card: its tag, the question, the thing (now, then proposed), who asks and
// why, the answers (the first is filled), and what each answer does. A closer look (Why?) opens in the peek.
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { type Card, api } from "../api";
import { useHints } from "../ask/hints";
import { Face, Icon, KenCharacter, Peek, State } from "../parts";
import { dayKey, hm, parseLocal, shortDate } from "../time";
import { rightsTrust } from "../agents/rights";
import { type Field, fieldLabel } from "../ledger/data";
import { FieldValue, Readers, useAgents, useWorld } from "../ledger/shared";
import { type Answer, YOU, actorOf, askerOf, cardLabel, iconOf } from "./model";

interface Props {
  cards: Card[]; // every card of this visit, in a fixed order: the cell holds them all
  queue: Card[]; // the open ones, the front one first
  answered: Answer[]; // what you answered on this page
  busy: boolean; // an answer is on its way: the answer buttons wait
  loading: boolean;
  failed: boolean;
  retry: () => void;
  now: number;
  slot: RefObject<HTMLDivElement | null>;
  onAnswer: (card: Card, yes: boolean) => void;
  onSkip: (id: string) => void;
  held: string | null; // the last answer, not sent yet: its words
  onUndo: () => void;
}

const SETTLE = 400; // ms after a new card takes the front: a second click or key meant for the old one is dropped

const isUrl = (ref: string) => /^https?:\/\//.test(ref);
// Ken's own writes are "ken" in the data; a person reads Ken (rule 21)
const byName = (who: string) => (who === "owner" ? "you" : who === "ken" ? "Ken" : who);
const byKen = (note: string) => note.replace(/\bproposed by ken\b/g, "proposed by Ken");
/** The evidence a person can read: links, and named sources. A bare action id from a channel
 *  ("mcp:agent:x" + a hex id) says nothing to a reader, so it is left out. */
const readable = (card: Card) =>
  (card.evidence ?? []).filter((e) => isUrl(e.ref) || (e.source && !e.source.startsWith("mcp:")));
const when = (at: string, now: number) => {
  const m = parseLocal(at);
  return dayKey(m) === dayKey(now) ? hm(m) : `${shortDate(m)}, ${hm(m)}`;
};

/** The value in the ledger now that a yes would change: a record write or an identity question.
 *  null: the card adds a new record (a retire or a links card says it in its question). */
export const held = (card: Card) => (/^(identity:|[^:]*$)/.test(card.kind) ? card.current ?? card.existing ?? null : null);

const said = (a: Answer) => a.card.show.done[a.yes ? 0 : 1];

/** The five card heights at the desktop scale (px), 48 px (two lines) apart; the touch and phone scales multiply
 *  them by --nstep (home.css). A card takes the first that holds it; past the last it is clipped. */
export const STEPS = [208, 256, 304, 352, 400];
export const stepOf = (need: number, k = 1) => {
  const i = STEPS.findIndex((s) => s * k >= need);
  return { h: Math.round(STEPS.at(i < 0 ? -1 : i)! * k), clip: i < 0 };
};

/** The card's height from what it holds: the body (tag, question, the thing) and the foot (who asks, the
 *  answers). Both are measured at their own height, so the result does not depend on the height it sets. */
function useStep(body: RefObject<HTMLDivElement | null>, foot: RefObject<HTMLDivElement | null>) {
  const [step, setStep] = useState<{ h: number; clip: boolean } | null>(null);
  useLayoutEffect(() => {
    const b = body.current, f = foot.current;
    if (!b || !f || typeof ResizeObserver === "undefined") return; // a test DOM: the card's own height
    const fit = () => {
      const k = parseFloat(getComputedStyle(b).getPropertyValue("--nstep")) || 1;
      const next = stepOf(b.offsetHeight + f.offsetHeight, k);
      setStep((s) => (s && s.h === next.h && s.clip === next.clip ? s : next));
    };
    const ro = new ResizeObserver(fit);
    ro.observe(b);
    ro.observe(f);
    return () => ro.disconnect();
  }, [body, foot]);
  return step;
}

export function NeedsYou({ slot, ...p }: Props) {
  const [peek, setPeek] = useState<{ card: Card } | "done" | null>(null);
  const front = p.queue[0];
  const focusNext = useRef(false);
  const shown = useRef<string | undefined>(undefined);
  const settled = useRef(true);

  useEffect(() => {
    // after an answer the button is gone: focus goes to what took its place
    if (focusNext.current) {
      focusNext.current = false;
      slot.current?.querySelector<HTMLElement>(".stk > [tabindex='-1']:not(.off)")?.focus({ preventScroll: true });
    }
    // a new card at the front: drop answers for a moment (the rest of a double click, a held key)
    const first = shown.current === undefined;
    shown.current = front?.card_id;
    if (first) return;
    settled.current = false;
    const t = setTimeout(() => (settled.current = true), SETTLE);
    return () => clearTimeout(t);
  }, [front?.card_id, slot]);

  const answer = (card: Card, yes: boolean, e?: MouseEvent | KeyboardEvent) => {
    if (p.busy || !settled.current) return;
    if (e && ("repeat" in e ? e.repeat : e.detail > 1)) return;
    focusNext.current = true;
    setPeek(null);
    p.onAnswer(card, yes);
  };
  // Undo: the card comes back to the front, and the focus goes to it
  const undo = () => {
    focusNext.current = true;
    p.onUndo();
  };
  const ctx = peek && peek !== "done" ? peek.card : null;
  const open = ctx && p.queue.some((c) => c.card_id === ctx.card_id);

  return (
    <section className="needs" aria-labelledby="needs">
      <h2 id="needs">Needs you</h2>
      <div className="card nslot" ref={slot} aria-busy={p.loading}>
        {p.loading ? (
          <div className="rcpt"><State>Loading the cards…</State></div>
        ) : p.failed && !p.cards.length ? (
          <div className="rcpt"><State retry={p.retry}>Could not load the cards.</State></div>
        ) : !p.cards.length ? (
          <AllClear answered={[]} />
        ) : (
          <div className="stk">
            {p.cards.map((c) => (
              <CardView key={c.card_id} card={c} active={c.card_id === front?.card_id} busy={p.busy} now={p.now}
                canSkip={p.queue.length > 1} onAnswer={answer} onSkip={p.onSkip} onUndo={undo} onContext={() => setPeek({ card: c })} />
            ))}
            {!front && <AllClear answered={p.answered} />}
          </div>
        )}
      </div>
      <div className="ft" role="status">
        {p.held ? (
          <span className="last">
            Noted: <b>{p.held}</b>
            <button type="button" className="lnk" aria-keyshortcuts="Z" onClick={undo}>Undo</button>
          </span>
        ) : p.answered.length > 0 && (
          <button type="button" className="lnk dn" aria-haspopup="dialog" onClick={() => setPeek("done")}>
            <Icon name="check" />You answered · {p.answered.length}
          </button>
        )}
        <span className="keys" aria-hidden="true">Y yes · N no · S skip · Z undo · D discuss</span>
        {p.queue.length > 1 && front && (
          <button type="button" className="lnk" aria-keyshortcuts="S" onClick={() => p.onSkip(front.card_id)}>
            Skip<Icon name="go" />
          </button>
        )}
      </div>
      <Peek
        open={peek !== null}
        onOpenChange={(o) => !o && setPeek(null)}
        kicker={ctx ? ctx.title : "Needs you"}
        title={ctx ? "Context" : `You answered · ${p.answered.length}`}
        fallback={() => slot.current?.querySelector<HTMLElement>(".stk > [tabindex='-1']:not(.off)") ?? null}
        footer={ctx && open ? <Answers card={ctx} busy={p.busy} onAnswer={answer} /> : undefined}
      >
        {ctx ? <Context card={ctx} now={p.now} /> : <AnsweredList answered={p.answered} />}
      </Peek>
    </section>
  );
}

function AnsweredList({ answered }: { answered: Answer[] }) {
  return (
    <ul className="pkl">
      {answered.map((a) => (
        <li key={a.card.card_id}>
          <Face actor={askerOf(a.card)} />
          <span className="x">
            <span>{said(a)}</span>
            <small>{cardLabel(a.card)}</small>
          </span>
          <time>{hm(a.at)}</time>
        </li>
      ))}
    </ul>
  );
}

/** A card's two answers: the first (yes) filled with ink. `keys`: the card answers Y and N (Home). */
export function Answers(p: {
  card: Card;
  busy: boolean;
  onAnswer: (c: Card, yes: boolean, e: MouseEvent) => void;
  describe?: string;
  keys?: boolean;
}) {
  return (
    <>
      <button type="button" className="btn pri" disabled={p.busy} aria-describedby={p.describe}
        aria-keyshortcuts={p.keys ? "Y" : undefined} onClick={(e) => p.onAnswer(p.card, true, e)}>
        {p.card.show.yes}
      </button>
      <button type="button" className="btn" disabled={p.busy} aria-describedby={p.describe}
        aria-keyshortcuts={p.keys ? "N" : undefined} onClick={(e) => p.onAnswer(p.card, false, e)}>
        {p.card.show.no}
      </button>
    </>
  );
}

function CardView(p: {
  card: Card;
  active: boolean;
  busy: boolean;
  now: number;
  canSkip: boolean;
  onAnswer: (c: Card, yes: boolean, e: MouseEvent | KeyboardEvent) => void;
  onSkip: (id: string) => void;
  onUndo: () => void;
  onContext: () => void;
}) {
  const { card } = p;
  const id = card.card_id;
  const navigate = useNavigate();
  const effect = card.show.effect ?? card.show.done;
  // keys on the card that has focus: Y yes, N no, S skip, Z undo, D discuss in Ask. A held key is one press.
  const keys = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return;
    const k = e.key.toLowerCase();
    if (k === "y" || k === "n") p.onAnswer(card, k === "y", e);
    else if (k === "s" && p.canSkip && !e.repeat) p.onSkip(id);
    else if (k === "z" && !e.repeat) p.onUndo();
    else if (k === "d") void navigate(`/ask?card=${id}`);
    else return;
    e.preventDefault();
  };
  const body = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const step = useStep(body, foot);
  return (
    <div className={p.active ? "nc" : "nc off"} data-card={id} tabIndex={-1} aria-labelledby={`q-${id}`}
      onKeyDown={keys} inert={!p.active} aria-hidden={!p.active} style={step ? { height: step.h } : undefined}>
      <div className={step?.clip ? "ncb clip" : "ncb"}>
        <div ref={body}>
          <span className="tag">{card.title}</span>
          <p className="q" id={`q-${id}`}>{card.show.question}</p>
          <NowProposed card={card} />
        </div>
      </div>
      <div className="ncf" ref={foot}>
        <AskedBy card={card}>
          <button type="button" className="lnk in" aria-haspopup="dialog" onClick={p.onContext}>{step?.clip ? "Show all" : "Why?"}</button>
        </AskedBy>
        <div className="a">
          <Answers card={card} busy={p.busy} onAnswer={p.onAnswer} describe={`q-${id} eff-${id}`} keys />
          <Link className="lnk" to={`/ask?card=${id}`} aria-keyshortcuts="D">Discuss in Ask</Link>
        </div>
        <p className="hint" id={`eff-${id}`}>If yes: {effect[0]}. · If no: {effect[1]}.</p>
      </div>
    </div>
  );
}

/** Who asks, and why: the asker's face and name, then the card's note or where it came from. */
export function AskedBy({ card, children }: { card: Card; children?: ReactNode }) {
  const asker = card.agent?.proposed_by === "owner" ? YOU : askerOf(card);   // an agent you proposed yourself: you
  const via = readable(card).find((e) => !isUrl(e.ref))?.source || (card.who === "owner" ? "your own write" : "");   // a link has its chip
  return (
    <p className="by">
      <Face actor={asker} size={20} />
      <span>{card.agent && "Proposed by "}<b>{asker.name}</b>{(card.note || via) && ` · ${card.note || via}`}{children && <>{" "}{children}</>}</span>
    </p>
  );
}

/** The thing a card asks about: what the ledger holds now, an arrow, then what is proposed (its label in blue: it
 *  waits for you). A new record shows the proposal alone; a new person, its face, name and note. No box of its
 *  own: the card is the one surface. */
export function NowProposed({ card }: { card: Card }) {
  const now = held(card);
  const person = card.kind.startsWith("people.") && card.subject;
  const proposed = person ? (
    <div className="bx"><Face actor={{ key: card.subject!, kind: "person", name: card.subject! }} size={28} /><span><b>{card.subject}</b><small>{card.question}</small></span></div>
  ) : card.agent ? (
    <div className="bx"><Face actor={{ key: `agent:${card.agent.name}`, kind: "agent", name: card.agent.name }} size={28} platform={card.agent.platform || null} />
      <span><b>{card.agent.name}</b><AgentValue a={card.agent} /></span></div>
  ) : card.items ? (
    card.items.map((i) => (
      <div className="bx" key={`${i.kind}:${i.name}`}>
        {i.kind === "person" ? <Face actor={{ key: i.name, kind: "person", name: i.name }} size={28} /> : <span className="ik"><Icon name={iconOf(i.kind === "project" ? "projects" : i.kind === "asset" ? "assets" : "facts")} /></span>}
        <span><b>{i.name}</b><small>{i.note}</small></span>
      </div>
    ))
  ) : (
    <div className="bx"><span><small className="pr">Proposed</small>{card.json?.proposed ? <KindValue card={card} v={card.json.proposed} /> : <b>{card.question}</b>}
      {card.links && card.links.length > 0 && <small>Links: {card.links.map((l) => `${l.rel} ${l.name}`).join(", ")}</small>}</span></div>
  );
  if (now == null) return <div className="what">{proposed}</div>;
  return (
    <div className="what" role="group" aria-label="Now and proposed">
      <div className="bx"><span><small>Now</small>{card.json?.current ? <KindValue card={card} v={card.json.current} /> : <b>{now}</b>}</span></div>
      <span className="vs" aria-hidden="true"><Icon name="arrow" /></span>
      {proposed}
    </div>
  );
}

/** A card that adds an agent: where it runs, its rights in the words of the Agents page, and its first commitments.
 *  Why and who proposed it are under the card (AskedBy). */
function AgentValue({ a }: { a: NonNullable<Card["agent"]> }) {
  return (
    <dl className="kfs" aria-label="The agent">
      <div><dt>Platform</dt><dd>{a.platform || "Not set"}</dd></div>
      <div><dt>Rights</dt><dd>{rightsTrust(a.rights)}</dd></div>
      {a.commitments.length > 0 && <div><dt>Commitments</dt><dd>{a.commitments.map((t) => <span key={t} className="kl">{t}</span>)}</dd></div>}
    </dl>
  );
}

/** A card about a kind: what it is and its fields (type, required, values, what a ref points to). A card about a
 *  record of a defined kind: its fields, as its Ledger page shows them. Never the JSON Ken stores. */
function KindValue({ card, v }: { card: Card; v: Record<string, unknown> }) {
  const world = useWorld();
  if (card.kind.startsWith("kinds.")) {
    const fields = (v.fields ?? {}) as Record<string, Field>;
    return (
      <>
        {typeof v.description === "string" && <span className="kd">{v.description}</span>}
        <ul className="kfs" aria-label="Fields">
          {Object.entries(fields).map(([f, s]) => (
            <li key={f}>
              <b>{f}</b>
              <span>{[s.type === "ref" ? `ref to ${s.to}` : s.type === "enum" ? `one of ${s.values?.join(", ")}` : s.type,
                s.required && "required"].filter(Boolean).join(" · ")}</span>
            </li>
          ))}
        </ul>
      </>
    );
  }
  const spec = world.data?.kinds?.find((k) => k.kind === card.kind.split(".", 1)[0])?.fields ?? {};
  return (
    <dl className="kfs">
      {Object.keys({ ...spec, ...v }).filter((f) => v[f] != null).map((f) => (
        <div key={f}><dt>{fieldLabel(f)}</dt><dd><FieldValue f={spec[f] ?? { type: "text" }} v={String(v[f])} world={world.data} /></dd></div>
      ))}
    </dl>
  );
}

/** Nothing waits for you: Ken's character, one line, and what to do next, from your own ledger: questions
 *  that open Ask, and Plug in an agent while fewer than 2 agents have a live token. After your answers it
 *  takes the answered cards' place; what you answered is in the peek below. */
function AllClear({ answered }: { answered: Answer[] }) {
  const qs = useHints() ?? [];
  const agents = useAgents();
  const plug = agents.isSuccess && agents.data.filter((a) => !a.revoked && a.tokens.some((t) => !t.revoked)).length < 2;
  const yes = answered.filter((a) => a.yes).length;
  const no = answered.length - yes;
  const counts = [yes && `yes to ${yes}`, no && `no to ${no}`].filter(Boolean).join(", ");
  const last = Math.max(...answered.map((a) => a.at));
  return (
    <div className="rcpt clear" role="status" tabIndex={-1}>
      <KenCharacter size={40} />
      <b>{answered.length ? `All clear · ${hm(last)}` : "Nothing needs you"}</b>
      <p>{answered.length ? `You said ${counts}.` : "When an agent proposes a change that Ken cannot settle alone, it waits here."}</p>
      <div className="hints">
        {qs.slice(0, plug ? 2 : 3).map((q) => (
          <Link key={q} className="btn" to="/ask" state={{ ask: q }}><Icon name="chat" /><span>{q}</span></Link>
        ))}
        {plug && <Link className="btn" to="/agents/new"><Icon name="plug" /><span>Plug in an agent</span></Link>}
      </div>
    </div>
  );
}

/** The kind's namespace when a card is about one named record Ken may hold (who_is finds it). */
function recordOf(card: Card): string | null {
  const ns = card.kind.replace(/^(links|retire):/, "").split(".", 1)[0];
  return card.subject && (ns === "people" || ns === "projects" || ns === "assets") ? card.subject : null;
}

/** What Ken holds on a card. `bare`: under a pinned card (Ask's card thread), which already shows Now,
 *  Proposed and who asked: only the record, who read it, its last changes, and the card's links. */
export function Context({ card, now, bare }: { card: Card; now: number; bare?: boolean }) {
  // bare: any record a card is about (a rule, a decision too), since the pinned card shows the rest
  const named = bare && card.subject && /^[a-z]+\.[^:]+$/.test(card.kind) ? card.subject : recordOf(card);
  const task = useQuery({
    queryKey: ["context", card.task_id], queryFn: () => api.context(card.task_id!), enabled: !!card.task_id,
  });
  const who = useQuery({ queryKey: ["who", named], queryFn: () => api.whoIs(named!), enabled: !!named });
  const asker = askerOf(card);
  return (
    <>
      {bare ? (
        <>
          {card.note && <p className="note">{card.note}</p>}
          {!card.note && !named && !card.task_id && !card.items && !readable(card).some((e) => isUrl(e.ref)) && (
            <p className="note dim">Ken holds nothing more on this card than it shows above.</p>
          )}
          {readable(card).some((e) => isUrl(e.ref)) && (
            <p className="note dim">From {readable(card).filter((e) => isUrl(e.ref)).map((e, i) => (
              <span key={e.ref}>{i > 0 && ", "}<a className="lnk in" href={e.ref} target="_blank" rel="noreferrer">{e.source || e.ref}</a></span>
            ))}</p>
          )}
        </>
      ) : <dl className="pkf">
        {held(card) != null && <div className="w"><dt>Now</dt><dd>{card.json?.current ? <KindValue card={card} v={card.json.current} /> : held(card)}</dd></div>}
        <div className="w"><dt>Proposed</dt><dd>{card.agent ? <>{card.question}<AgentValue a={card.agent} /></>
          : card.json?.proposed ? <KindValue card={card} v={card.json.proposed} /> : card.question}</dd></div>
        {card.note && <div className="w"><dt>Why</dt><dd>{card.note}</dd></div>}
        <div><dt>Asked by</dt><dd><Face actor={asker} size={20} />{asker.name}</dd></div>
        {card.at && <div><dt>When</dt><dd>{when(card.at, now)}</dd></div>}
        {readable(card).length > 0 && (
          <div className="w">
            <dt>From</dt>
            <dd>
              {readable(card).map((e) =>
                isUrl(e.ref) ? (
                  <a key={e.ref} className="chip" href={e.ref} target="_blank" rel="noreferrer"><Icon name="out" /><span>{e.source || e.ref}</span></a>
                ) : (
                  <span key={e.ref} className="chip"><span>{e.source}</span></span>
                ),
              )}
            </dd>
          </div>
        )}
      </dl>}
      {card.items && (
        <>
          <h3>Items</h3>
          <ul className="pkl">
            {card.items.map((i) => (
              <li key={`${i.kind}:${i.name}`}><span className="x"><span className="pk">{i.name}</span><small>{i.kind} · {i.note}</small></span></li>
            ))}
          </ul>
        </>
      )}
      {card.task_id && (
        task.isPending ? <State>Loading the commitment…</State>
          : task.isError || task.data.error || !task.data.task ? <State retry={() => void task.refetch()}>Could not load the commitment.</State>
          : (
            <>
              <h3>The commitment</h3>
              <p className="note">{task.data.task.text}</p>
              <dl className="pkf">
                <div><dt>Deadline</dt><dd>{task.data.task.deadline ? when(task.data.task.deadline, now) : "None"}</dd></div>
                <div><dt>Owner</dt><dd>{task.data.task.owner ?? "You"}</dd></div>
              </dl>
              {task.data.related && task.data.related.length > 0 && (
                <>
                  <h3>Related</h3>
                  <ul className="pkl">
                    {task.data.related.slice(0, 5).map((r) => (
                      <li key={r.name}><span className="x"><span className="pk">{r.name}</span><small>{r.kind} · {r.why}</small></span></li>
                    ))}
                  </ul>
                </>
              )}
              {task.data.last_report && (
                <>
                  <h3>Last report</h3>
                  <p className="note">{task.data.last_report.what} <span className="dim">· {when(task.data.last_report.when, now)}</span></p>
                </>
              )}
            </>
          )
      )}
      {named && (
        who.isPending ? <State>Loading {named}…</State>
          : who.isError ? <State retry={() => void who.refetch()}>Could not load {named}.</State>
          : !who.data.known ? <><h3>In the ledger</h3><p className="note dim">Ken does not hold {named} yet.</p></>
          : (
            <>
              <h3>{who.data.name} in the ledger</h3>
              {who.data.note && <p className="note">{who.data.note}</p>}
              {who.data.links && who.data.links.length > 0 && (
                <ul className="pkl">{who.data.links.map((l) => <li key={l.text}><span className="x">{l.text}</span></li>)}</ul>
              )}
              {bare && (
                <dl className="pkf"><div className="w"><dt>Read by</dt><dd><Readers name={who.data.name} ns={card.kind.split(".", 1)[0]!} compact /></dd></div></dl>
              )}
              {who.data.history && who.data.history.length > 0 && (
                <>
                  <h3>Last changes</h3>
                  <ul className="pkl">
                    {who.data.history.slice(0, 3).map((h, i) => (
                      <li key={i}>
                        <Face actor={actorOf(h.who, h.by)} size={20} />
                        <span className="x"><span>{h.what === "created" ? "Added" : "Changed"}{h.who ? ` by ${byName(h.who)}` : ""}</span>{h.detail && <small>{byKen(h.detail)}</small>}</span>
                        {h.when && <time>{when(h.when, now)}</time>}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )
      )}
    </>
  );
}
