// Needs you: the one place that asks, one card at a time. Every card of this visit sits in one grid
// cell, stacked, so the cell is as tall as the tallest card and an answer never changes the page height:
// the next card shows in the same place, the answered one stays in the cell, hidden, until the page
// reloads. A card shows its type, the question, Now → Proposed, who asks, what each answer does, then
// the answers, pinned at its foot. A closer look opens in the peek.
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type MouseEvent, type RefObject, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { type Card, api } from "../api";
import { useHints } from "../ask/hints";
import { Face, Icon, type IconName, KenCharacter, Peek, State } from "../parts";
import { dayKey, hm, parseLocal, shortDate } from "../time";
import { type Field, fieldLabel } from "../ledger/data";
import { FieldValue, Readers, useAgents, useWorld } from "../ledger/shared";
import { type Answer, actorOf, askerOf, cardLabel, iconOf } from "./model";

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
  onFront: (id: string) => void;
}

const SETTLE = 400; // ms after a new card takes the front: a second click or key meant for the old one is dropped

const isUrl = (ref: string) => /^https?:\/\//.test(ref);
// Ken's own writes are "ken" in the data; a person reads Ken (rule 21)
const byName = (who: string) => (who === "owner" ? "you" : who === "ken" ? "Ken" : who);
const byKen = (note: string) => note.replace(/\bproposed by ken\b/g, "proposed by Ken");
const host = (ref: string) => {
  try {
    return new URL(ref).host;
  } catch {
    return ref;
  }
};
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

export function typeIcon(card: Card): IconName {
  if (held(card) != null) return "pen";
  return iconOf(card.kind);
}

const said = (a: Answer) => a.card.show.done[a.yes ? 0 : 1];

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
  const ctx = peek && peek !== "done" ? peek.card : null;
  const open = ctx && p.queue.some((c) => c.card_id === ctx.card_id);

  return (
    <section className="needs" aria-labelledby="needs">
      <div className="nh">
        <h2 id="needs">
          Needs you{p.queue.length > 0 && <span className="n"> {p.queue.length}</span>}
        </h2>
        <span className="sp" />
        {p.queue.length > 1 && front && (
          <button type="button" className="btn sm" aria-keyshortcuts="S" onClick={() => p.onSkip(front.card_id)}>
            Skip<Icon name="go" />
          </button>
        )}
      </div>
      <div className="card nslot" ref={slot} aria-busy={p.loading}>
        {p.loading ? (
          <div className="rcpt"><State>Loading the cards…</State></div>
        ) : p.failed && !p.cards.length ? (
          <div className="rcpt"><State retry={p.retry}>Could not load the cards.</State></div>
        ) : !p.cards.length ? (
          <AllClear answered={[]} over={false} />
        ) : (
          <div className="stk">
            {p.cards.map((c) => (
              <CardView key={c.card_id} card={c} active={c.card_id === front?.card_id} busy={p.busy} now={p.now}
                canSkip={p.queue.length > 1} onAnswer={answer} onSkip={p.onSkip} onContext={() => setPeek({ card: c })} />
            ))}
            {!front && <AllClear answered={p.answered} over />}
          </div>
        )}
      </div>
      <div className="upn">
        {p.queue.length > 1 && (
          <>
            <span>Up next</span>
            {p.queue.slice(1).map((c) => (
              <button key={c.card_id} type="button" className="lnk nx" onClick={() => p.onFront(c.card_id)}
                aria-label={`Up next: ${c.show.question} ${cardLabel(c)}`}>
                <Face actor={askerOf(c)} size={20} />
                <span>{cardLabel(c)}</span>
              </button>
            ))}
          </>
        )}
        <span className="sp" />
        {p.answered.length > 0 && (
          <button type="button" className="lnk dn" aria-haspopup="dialog" onClick={() => setPeek("done")}>
            <Icon name="check" />You answered · {p.answered.length}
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

function Answers(p: {
  card: Card;
  busy: boolean;
  onAnswer: (c: Card, yes: boolean, e: MouseEvent) => void;
  describe?: string;
}) {
  return (
    <>
      <button type="button" className="btn sm" disabled={p.busy} aria-describedby={p.describe}
        aria-keyshortcuts={p.describe && "Y"} onClick={(e) => p.onAnswer(p.card, true, e)}>
        {p.card.show.yes}
      </button>
      <button type="button" className="btn sm" disabled={p.busy} aria-describedby={p.describe}
        aria-keyshortcuts={p.describe && "N"} onClick={(e) => p.onAnswer(p.card, false, e)}>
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
  onContext: () => void;
}) {
  const { card } = p;
  const id = card.card_id;
  const navigate = useNavigate();
  const asker = askerOf(card);
  const ev = readable(card);
  const via = ev.find((e) => !isUrl(e.ref))?.source || (card.who === "owner" ? "your own write" : "");   // a link has its chip
  const effect = card.show.effect ?? card.show.done;
  // keys on the card that has focus: Y yes, N no, S skip, D discuss in Ask. A held key is one press.
  const keys = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return;
    const k = e.key.toLowerCase();
    if (k === "y" || k === "n") p.onAnswer(card, k === "y", e);
    else if (k === "s" && p.canSkip && !e.repeat) p.onSkip(id);
    else if (k === "d") void navigate(`/ask?card=${id}`);
    else return;
    e.preventDefault();
  };
  return (
    <div className={p.active ? "nc" : "nc off"} data-card={id} tabIndex={-1} aria-labelledby={`q-${id}`}
      onKeyDown={keys} inert={!p.active} aria-hidden={!p.active}>
      <div className="ncb">
        <span className="tyl"><Icon name={typeIcon(card)} />{card.title}</span>
        <p className="q" id={`q-${id}`}>{card.show.question}</p>
        <NowProposed card={card} />
        {card.note && <p className="why">{card.note}</p>}
        <div className="wy2">
          <span className="ln">
            <Face actor={asker} size={20} />
            <b>{asker.name}</b>
            <span className="dim">{[via, card.at && when(card.at, p.now)].filter(Boolean).join(" · ")}</span>
            {ev.filter((e) => isUrl(e.ref)).slice(0, 2).map((e) => (
              <a key={e.ref} className="chip" href={e.ref} target="_blank" rel="noreferrer">
                <Icon name="out" /><span>{e.source || host(e.ref)}</span>
              </a>
            ))}
          </span>
        </div>
      </div>
      <div className="nca">
        <p className="eff" id={`eff-${id}`}>
          <span><b>Yes:</b> {effect[0]}.</span>
          <span><b>No:</b> {effect[1]}.</span>
        </p>
        <div className="a">
          <Answers card={card} busy={p.busy} onAnswer={p.onAnswer} describe={`q-${id} eff-${id}`} />
          <Link className="lnk" to={`/ask?card=${id}`} aria-keyshortcuts="D"><Icon name="chat" />Discuss in Ask</Link>
          <button type="button" className="lnk ctxb" aria-haspopup="dialog" onClick={p.onContext}>
            See context<Icon name="go" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** Now → Proposed. Solid is in the ledger, dashed is not yet. A new item shows Proposed alone. */
function NowProposed({ card }: { card: Card }) {
  const now = held(card);
  const long = Math.max(now?.length ?? 0, card.question.length) > 80;   // both sides in one size
  const person = card.kind.startsWith("people.") && card.subject;
  const proposed = (
    <div className="mini pend">
      <span className="ml">Proposed</span>
      {person ? (
        <ul className="ppl">
          <li>
            <Face actor={{ key: card.subject!, kind: "person", name: card.subject! }} size={32} />
            <span><b>{card.subject}</b><small>{card.question}</small></span>
          </li>
        </ul>
      ) : card.items ? (
        <ul className="ppl">
          {card.items.map((i) => (
            <li key={`${i.kind}:${i.name}`}>
              {i.kind === "person" ? <Face actor={{ key: i.name, kind: "person", name: i.name }} size={32} /> : <span className="ik"><Icon name={iconOf(i.kind === "project" ? "projects" : i.kind === "asset" ? "assets" : "facts")} /></span>}
              <span><b>{i.name}</b><small>{i.note}</small></span>
            </li>
          ))}
        </ul>
      ) : card.json?.proposed ? (
        <KindValue card={card} v={card.json.proposed} />
      ) : (
        <b className={`mv${long ? " long" : ""}`}>{card.question}</b>
      )}
      {card.links && card.links.length > 0 && (
        <span className="mf">Links: {card.links.map((l) => `${l.rel} ${l.name}`).join(", ")}</span>
      )}
    </div>
  );
  if (now == null) return <div className="ba solo">{proposed}</div>;
  return (
    <div className="ba" role="group" aria-label="Now and proposed">
      <div className="mini">
        <span className="ml">Now</span>
        {card.json?.current ? <KindValue card={card} v={card.json.current} /> : <b className={`mv${long ? " long" : ""}`}>{now}</b>}
      </div>
      <span className="vs" aria-hidden="true"><Icon name="arrow" /></span>
      {proposed}
    </div>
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
 *  lies over the answered cards, which keep the cell's height; what you answered is in the peek below. */
function AllClear({ answered, over }: { answered: Answer[]; over: boolean }) {
  const qs = useHints() ?? [];
  const agents = useAgents();
  const plug = agents.isSuccess && agents.data.filter((a) => !a.revoked && a.tokens.some((t) => !t.revoked)).length < 2;
  const yes = answered.filter((a) => a.yes).length;
  const no = answered.length - yes;
  const counts = [yes && `yes to ${yes}`, no && `no to ${no}`].filter(Boolean).join(", ");
  const last = Math.max(...answered.map((a) => a.at));
  return (
    <div className={over ? "rcpt clear over" : "rcpt clear"} role="status" tabIndex={-1}>
      <KenCharacter size={56} />
      <b>{answered.length ? `All clear · ${hm(last)}` : "Nothing needs you"}</b>
      <p>{answered.length ? `You said ${counts}.` : "When an agent proposes a change that Ken cannot settle alone, it waits here."}</p>
      <div className="hints">
        {qs.slice(0, plug ? 2 : 3).map((q) => (
          <Link key={q} className="btn sm" to="/ask" state={{ ask: q }}><Icon name="chat" /><span>{q}</span></Link>
        ))}
        {plug && <Link className="btn sm" to="/agents/new"><Icon name="plug" /><span>Plug in an agent</span></Link>}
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
        <div className="w"><dt>Proposed</dt><dd>{card.json?.proposed ? <KindValue card={card} v={card.json.proposed} /> : card.question}</dd></div>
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
