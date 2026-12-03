// Analytics: the ledger's own activity, several charts on one page. No KPIs and no business numbers (those
// live in the KPI plugin). The data: changes(since) with its counts over every row (by hour, kind, who and
// answer), reads(since) for the reads and the most-read entries, pending for what waits, GET /tokens for
// the agents. A short range by hour from the day the ledger began; a long one by day once it is older.
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, type ReactNode, useState } from "react";
import { Link } from "react-router";
import { type Card, type Change, type Principal, api, tokens } from "../api";
import { canRead, kindLabel } from "../agents/rights";
import { type Actor, Face, State } from "../parts";
import { DAY, hm, isoLocal, parseLocal, shortDate, startOfDay } from "../time";
import "../screens.css";

const HOUR = 3_600_000;
const SHORT = 72;            // hours in the hour view
const LONG = 30;             // days in the day view
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`;

function floorHour(ms: number) {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}
function next(ms: number, unit: "hour" | "day") {
  const d = new Date(ms);
  if (unit === "hour") d.setHours(d.getHours() + 1);
  else d.setDate(d.getDate() + 1);
  return d.getTime();
}

type Bin = { lo: number; hi: number; n: number; w: number };

/** One bar per hour or day from `lo` to now: the changes in the ledger (n) and the cards that wait (w). */
export function bins(lo: number, now: number, unit: "hour" | "day", byHour: Record<string, number>, cards: Card[]): Bin[] {
  const out: Bin[] = [];
  for (let t = lo; t <= now; t = next(t, unit)) out.push({ lo: t, hi: next(t, unit), n: 0, w: 0 });
  const find = (ms: number) => out.find((b) => b.lo <= ms && ms < b.hi);
  for (const [k, n] of Object.entries(byHour)) {
    const b = find(parseLocal(`${k}:00`));
    if (b) b.n += n;
  }
  for (const c of cards) {
    const b = c.at ? find(parseLocal(c.at)) : undefined;
    if (b) b.w += 1;
  }
  return out;
}

function who(c: { who?: string | null; by?: string | null }): Actor {
  if (c.by === "ken" || c.who === "ken") return { key: "ken", kind: "ken", name: "Ken" };
  if (c.by === "owner" || c.who === "owner") return { key: "you", kind: "you", name: c.who && c.who !== "owner" ? c.who : "You" };
  if (!c.who) return { key: "?", kind: "unknown", name: "Someone" };
  return { key: c.who, kind: "agent", name: c.who };
}
const callerName = (id: string) => (id === "owner" ? "You" : id === "ken" ? "Ken" : id === "unknown" ? "Not known" : id);

const VERB: Record<string, string> = {
  created: "added", updated: "updated", done: "marked done", dropped: "dropped", rescheduled: "moved the deadline of",
  assigned: "assigned", linked: "linked", unlinked: "unlinked", forgotten: "forgot", answered: "answered a card on",
};
const ANSWER: Record<string, string> = { yes: "Yes", no: "No", not_same: "Not the same", failed: "Could not apply" };

export function Analytics() {
  const [now] = useState(Date.now);
  const [range, setRange] = useState<"hour" | "day">("hour");
  const [pick, setPick] = useState(-1);
  const base = startOfDay(now - (LONG - 1) * DAY);
  const all = useQuery({ queryKey: ["changes", "since", base], queryFn: () => api.changes(isoLocal(base)) });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });

  // the day the ledger began: its first change in the last 30 days, or the first card that waits
  const starts = [...Object.keys(all.data?.counts?.by_hour ?? {}).map((k) => parseLocal(`${k}:00`)),
    ...(cards.data ?? []).flatMap((c) => (c.at ? [parseLocal(c.at)] : []))];
  const start = starts.length ? Math.min(...starts) : null;
  const young = start !== null && start >= floorHour(now) - (SHORT - 1) * HOUR;
  const short = { lo: young ? floorHour(start) : floorHour(now) - (SHORT - 1) * HOUR, label: young ? `Since ${shortDate(start)}` : "Last 3 days" };
  const long = start !== null && start > base ? { lo: startOfDay(start), label: `Since ${shortDate(start)}` } : { lo: base, label: "Last 30 days" };
  const unit = young ? "hour" : range;
  const r = unit === "hour" ? short : long;
  const since = unit === "hour" ? short.lo : base;      // before the ledger began there is nothing: base reads the same

  const ch = useQuery({ queryKey: ["changes", "since", since], queryFn: () => api.changes(isoLocal(since)), enabled: start !== null });
  const reads = useQuery({ queryKey: ["reads", since], queryFn: () => api.reads(isoLocal(since)), enabled: start !== null });

  if (all.isPending || cards.isPending) return <div className="xwide"><Head /><State>Loading the ledger's activity…</State></div>;
  if (all.isError) return <div className="xwide"><Head /><State retry={() => void all.refetch()}>Could not load the changes: {all.error.message}</State></div>;
  if (start === null) {
    return (
      <div className="xwide">
        <Head />
        <div className="empty">
          <p><b>Nothing in the ledger yet.</b> When an agent reads Ken or proposes a change, and when you answer a card, the
            charts fill in here: changes by hour, reads and writes by agent, cards answered, changes by kind and the most-read entries.</p>
        </div>
      </div>
    );
  }

  const B = bins(r.lo, now, unit, ch.data?.counts?.by_hour ?? {}, cards.data ?? []);
  const last = B.map((b) => b.n + b.w > 0).lastIndexOf(true);
  const sel = pick >= 0 && pick < B.length && B[pick]!.n + B[pick]!.w > 0 ? pick : last;
  const opens = next(floorHour(start) + (SHORT - 1) * HOUR, "hour");
  // both lines sit in one cell, so a range pick never changes the head's height
  const subs = [`By hour, ${young ? "from the day the ledger began" : "the last 3 days"}.${young ? ` The day view opens on ${shortDate(opens)}.` : ""}`,
    `By day, ${long.label === "Last 30 days" ? "the last 30 days" : "from the day the ledger began"}.`];

  return (
    <div className="xwide">
      <Head>
        <div className="seg" role="group" aria-label="Range">
          <button type="button" aria-pressed={unit === "hour"} onClick={() => { setRange("hour"); setPick(-1); }}>{short.label}</button>
          <button type="button" aria-pressed={unit === "day"} disabled={young} aria-describedby="an-sub"
            onClick={() => { setRange("day"); setPick(-1); }}>{young ? "Last 30 days" : long.label}</button>
        </div>
        <p className="sub stk" id="an-sub">
          {subs.map((t, i) => <span key={i} className={i === (unit === "hour" ? 0 : 1) ? undefined : "off"} aria-hidden={i !== (unit === "hour" ? 0 : 1)}>{t}</span>)}
        </p>
      </Head>

      <section className="card cc" aria-labelledby="c-hr">
        <h2 id="c-hr">Changes by {unit}</h2>
        <p className="cs">
          <span><span className="lgk y" /> In the ledger</span><span><span className="lgk w" /> Waits for you</span>
          <span>Pick a bar to see its changes.</span>
        </p>
        {ch.isError ? <State retry={() => void ch.refetch()}>Could not load the changes: {ch.error.message}</State>
          : <Bars bins={B} unit={unit} sel={sel} now={now} onPick={setPick} />}
        <BinList bin={sel >= 0 ? B[sel] : undefined} unit={unit} cards={cards.data ?? []} />
      </section>

      <div className="cgrid">
        <AgentsChart label={r.label} changes={ch.data?.counts?.by_who} reads={reads.data?.agents} list={list.data} loading={ch.isPending || reads.isPending} />
        <CardsChart label={r.label} answers={ch.data?.counts?.answers} cards={cards.data ?? []} loading={ch.isPending} />
        <KindsChart label={r.label} byKind={ch.data?.counts?.by_kind} loading={ch.isPending} />
        <MostRead label={r.label} entries={reads.data?.entries} readers={reads.data?.agents.map((a) => a.who) ?? []} loading={reads.isPending} />
      </div>
    </div>
  );
}

function Head({ children }: { children?: ReactNode }) {
  return (
    <div className="ph">
      <h1>Analytics</h1>
      <span className="sp" />
      {children}
    </div>
  );
}

const binLabel = (b: Bin, unit: "hour" | "day") => (unit === "hour" ? `${shortDate(b.lo)}, ${hm(b.lo)}–${hm(b.hi)}` : shortDate(b.lo));

function Bars({ bins: B, unit, sel, now, onPick }: { bins: Bin[]; unit: "hour" | "day"; sel: number; now: number; onPick: (i: number) => void }) {
  const max = Math.max(1, ...B.map((b) => b.n + b.w));
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find((s) => s >= max / 3) ?? 10_000;
  const top = Math.ceil(max / step) * step;
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
  const every = Math.ceil(B.length / 6);
  const labels = B.flatMap((b, i) => {
    const h = new Date(b.lo).getHours();
    if ((unit === "hour" ? h % 6 !== 0 : i % every !== 0) || i / B.length > 0.86) return [];   // the end is "now"
    return [{ i, text: unit === "day" || h === 0 ? shortDate(b.lo) : hm(b.lo), alt: unit === "hour" ? h % 12 !== 0 : i % (every * 2) !== 0 }];
  });
  return (
    <div className="chartw hrc">
      <div className="plot">
        {ticks.map((t) => (
          <span key={t} className={t ? "gl" : "gl base"} style={{ bottom: `${(t / top) * 100}%` }}><i>{t}</i></span>
        ))}
        <div className="slots">
          {B.map((b, i) => (
            <span key={b.lo} className="slot">
              {b.n + b.w > 0 && (
                <button type="button" className="bar2" aria-pressed={i === sel} style={{ height: `${((b.n + b.w) / top) * 100}%` }}
                  aria-label={`${binLabel(b, unit)}: ${plural(b.n, "change")}${b.w ? `, ${b.w} waiting for you` : ""}. Shows them below.`}
                  onClick={() => onPick(i)}>
                  <span className="bk">
                    {b.w > 0 && <i className="w" style={{ flex: b.w }} />}
                    {b.n > 0 && <i className="n" style={{ flex: b.n }} />}
                    <span className="cap" aria-hidden="true">{b.n + b.w}</span>
                  </span>
                </button>
              )}
            </span>
          ))}
        </div>
      </div>
      <div className="xl" aria-hidden="true">
        {labels.map((l) => (
          <span key={l.i} className={l.alt ? "alt" : undefined} style={{ left: `${(l.i / B.length) * 100}%` }}>{l.text}</span>
        ))}
        <span className="nowt">{unit === "hour" ? `now ${hm(now)}` : "today"}</span>
      </div>
    </div>
  );
}

/** The changes of the bar you picked, in a box of one height: it scrolls inside, so the cards below never move. */
function BinList({ bin, unit, cards }: { bin?: Bin; unit: "hour" | "day"; cards: Card[] }) {
  const q = useQuery({
    queryKey: ["changes", "bin", bin?.lo, bin?.hi],
    queryFn: () => api.changes(isoLocal(bin!.lo), isoLocal(bin!.hi)),
    enabled: !!bin,
  });
  const rows: Change[] = (q.data?.changes ?? []).filter((c) => bin && parseLocal(c.at) < bin.hi);
  const waits = bin ? cards.filter((c) => c.at && bin.lo <= parseLocal(c.at) && parseLocal(c.at) < bin.hi) : [];
  return (
    <div className="hrl">
      <h3>
        {bin ? binLabel(bin, unit) : "No bar picked"}{" "}
        {bin && <span className="n">{plural(bin.n, "change")}{bin.w ? ` · ${bin.w} waiting` : ""}</span>}
      </h3>
      <ol className="chg" aria-label="The changes of the picked bar">
        {!bin ? null : q.isPending ? <li className="dim">Loading…</li>
          : q.isError ? <li className="dim">Could not load them: {q.error.message}</li>
          : (
            <>
              {waits.map((c) => (
                <li key={c.card_id}>
                  <Face actor={who(c)} size={24} />
                  <span className="x"><b>{who(c).name}</b> proposed <span>{c.subject || c.title}</span></span>
                  <Link className="st w" to="/">Waits for you</Link>
                  <time>{c.at ? hm(parseLocal(c.at)) : ""}</time>
                </li>
              ))}
              {rows.map((c, i) => (
                <li key={i}>
                  <Face actor={who(c)} size={24} />
                  <span className="x"><b>{who(c).name}</b> {VERB[c.change] ?? c.change} <span>{c.entry}</span></span>
                  <span className="st">{c.answer ? ANSWER[c.answer] ?? c.answer : kindLabel(c.kind)}</span>
                  <time>{hm(parseLocal(c.at))}</time>
                </li>
              ))}
              {q.data?.more && <li className="dim">Only the newest 200 show here.</li>}
            </>
          )}
      </ol>
    </div>
  );
}

const w = (v: number, max: number, room = 80): CSSProperties => ({ width: `${(v / Math.max(1, max)) * room}%` });

/** One chart card. Its body has one height in every state and range, and scrolls inside: a pick never moves the page. */
function Chart(props: { id: string; title: string; legend: ReactNode; children: ReactNode }) {
  return (
    <section className="card cc" aria-labelledby={props.id}>
      <h2 id={props.id}>{props.title}</h2>
      <p className="cs">{props.legend}</p>
      <div className="cbody">{props.children}</div>
    </section>
  );
}

function AgentsChart(p: { label: string; changes?: Record<string, number>; reads?: { who: string; reads: number }[]; list?: Principal[]; loading: boolean }) {
  const ids = new Set([...(p.list ?? []).map((x) => x.id), ...(p.reads ?? []).map((x) => x.who),
    ...Object.keys(p.changes ?? {}).filter((k) => !["owner", "ken", "unknown"].includes(k))]);
  const rows = [...ids].map((id) => ({ id, r: p.reads?.find((x) => x.who === id)?.reads ?? 0, n: p.changes?.[id] ?? 0, p: p.list?.find((x) => x.id === id) }))
    .filter((x) => !x.p?.revoked || x.r + x.n > 0)       // a revoked agent shows only while its reads or writes are in range
    .sort((a, b) => b.r + b.n - (a.r + a.n) || a.id.localeCompare(b.id));
  const max = Math.max(1, ...rows.flatMap((x) => [x.r, x.n]));
  return (
    <Chart id="c-rw" title="Reads and writes by agent"
      legend={<><span><span className="lgk y" /> Reads</span><span><span className="lgk n" /> Writes</span><span>{p.label}</span></>}>
      {p.loading ? <State>Loading…</State> : !rows.length ? <State>No agent yet. Plug one in on Agents.</State> : (
        <div className="pb">
          {rows.map((x) => (
            <div key={x.id} className="rw">
              <span className="who"><Face actor={{ key: x.id, kind: "agent", name: x.id }} size={24} /><span>{x.id}</span></span>
              {!x.r && !x.n ? <span className="dim">No reads or writes in this range</span> : (
                <span className="rw2">
                  <span className="tr">
                    {x.p && !canRead(x.p.rights) ? <span className="v dim">Write-only: reads nothing</span>
                      : <><span className="br" style={w(x.r, max)} /><span className="v">{plural(x.r, "read")}</span></>}
                  </span>
                  <span className="tr"><span className="br n" style={w(x.n, max)} /><span className="v">{plural(x.n, "write")}</span></span>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </Chart>
  );
}

function CardsChart(p: { label: string; answers?: Record<string, Record<string, number>>; cards: Card[]; loading: boolean }) {
  const waiting: Record<string, number> = {};
  p.cards.forEach((c) => (waiting[c.who || "unknown"] = (waiting[c.who || "unknown"] ?? 0) + 1));
  const ids = new Set([...Object.keys(p.answers ?? {}), ...Object.keys(waiting)]);
  // "not the same" is a no to the merge; "could not apply" was a yes that nothing could carry out
  const rows = [...ids].map((id) => {
    const a = p.answers?.[id] ?? {};
    return { id, y: (a.yes ?? 0) + (a.failed ?? 0), n: (a.no ?? 0) + (a.not_same ?? 0), wt: waiting[id] ?? 0 };
  }).sort((a, b) => b.y + b.n + b.wt - (a.y + a.n + a.wt));
  const max = Math.max(1, ...rows.map((x) => x.y + x.n + x.wt));
  const answered = rows.reduce((t, x) => t + x.y + x.n, 0);
  const waits = rows.reduce((t, x) => t + x.wt, 0);
  return (
    <Chart id="c-cards" title="Cards answered"
      legend={<><span><span className="lgk y" /> Yes</span><span><span className="lgk n" /> No</span><span><span className="lgk w" /> Waits for you</span>
        <span>{answered} answered · {waits} waiting · by who asked</span></>}>
      {p.loading ? <State>Loading…</State> : !rows.length ? <State>No card yet. A write Ken is not sure of becomes a card for you.</State> : (
        <div className="pb">
          {rows.map((x) => (
            <div key={x.id} className="rw">
              <span className="who">
                <Face actor={x.id === "ken" ? { key: "ken", kind: "ken", name: "Ken" } : x.id === "owner" ? { key: "you", kind: "you", name: "You" }
                  : x.id === "unknown" ? { key: "?", kind: "unknown", name: "?" } : { key: x.id, kind: "agent", name: x.id }} size={24} />
                <span>{callerName(x.id)}</span>
              </span>
              <span className="rw2">
                <span className="pbar" style={w(x.y + x.n + x.wt, max, 100)} aria-hidden="true">
                  {x.y > 0 && <i className="y" style={{ flex: x.y }} />}
                  {x.n > 0 && <i className="n" style={{ flex: x.n }} />}
                  {x.wt > 0 && <i className="w" style={{ flex: x.wt }} />}
                </span>
                <span className="v">{x.y} yes · {x.n} no{x.wt ? ` · ${x.wt} waiting` : ""}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </Chart>
  );
}

function KindsChart(p: { label: string; byKind?: Record<string, number>; loading: boolean }) {
  const rows = Object.entries(p.byKind ?? {}).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...rows.map((x) => x[1]));
  return (
    <Chart id="c-kind" title="Changes by kind" legend={<span>{p.label}. Writes and card answers, by the kind they touch.</span>}>
      {p.loading ? <State>Loading…</State> : !rows.length ? <State>No change in this range.</State> : (
        <div className="hb2">
          {rows.map(([k, n]) => (
            <div key={k} className="rw">
              <span className="chip"><span>{k === "batch" ? "Set-up batches" : kindLabel(k)}</span></span>
              <span className="tr"><span className="br" style={w(n, max, 85)} /><span className="v">{n}</span></span>
            </div>
          ))}
        </div>
      )}
    </Chart>
  );
}

function MostRead(p: { label: string; entries?: { entry: string; count: number }[]; readers: string[]; loading: boolean }) {
  const rows = (p.entries ?? []).slice(0, 8);
  const max = Math.max(1, ...rows.map((x) => x.count));
  return (
    <Chart id="c-read" title="Most read"
      legend={<span>{p.label}{p.readers.length ? `, by ${p.readers.join(", ")}` : ""}. A read that asks for one entry by name.</span>}>
      {p.loading ? <State>Loading…</State> : !rows.length ? <State>No agent asked for an entry by name in this range.</State> : (
        <div className="hb2">
          {rows.map((x) => (
            <div key={x.entry} className="rw">
              <span className="chip" title={x.entry}><span>{x.entry}</span></span>
              <span className="tr"><span className="br" style={w(x.count, max, 85)} /><span className="v">{x.count}</span></span>
            </div>
          ))}
        </div>
      )}
    </Chart>
  );
}
