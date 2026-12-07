// Analytics: the ledger's own activity, several charts on one page. No KPIs and no business numbers (those
// live in the KPI plugin). The data: changes(since) with its counts over every row (by hour, kind, who and
// answer), reads(since) for the reads and the most-read entries, pending for what waits, GET /tokens for
// the agents. Two ranges: the last 36 hours by hour, the last 30 days by day (24 and 14 on a phone).
// ponytail: hours and days are the browser's, as in time.ts: a browser in another zone than the engine
// shifts the bins by the difference.
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, type ReactNode, useState, useSyncExternalStore } from "react";
import { Link } from "react-router";
import { type Card, type Change, type Principal, type ReadsResult, api, tokens } from "../api";
import { canRead, kindLabel } from "../agents/rights";
import { entryPath, kindOfNoun } from "../ledger/data";
import { type Actor, Face, Icon, type IconName, State } from "../parts";
import { DAY, hm, isoLocal, parseLocal, shortDate, startOfDay } from "../time";
import { Diff, entryLink } from "./Agents";
import "../screens.css";

const HOUR = 3_600_000;
const SHORT = 36;            // hours in the hour view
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

const VERB: Record<string, string> = {
  created: "added", updated: "updated", done: "marked done", dropped: "dropped", rescheduled: "moved the deadline of",
  assigned: "assigned", linked: "linked", unlinked: "unlinked", forgotten: "forgot", answered: "answered a card on",
};
const ANSWER: Record<string, string> = { yes: "Yes", no: "No", not_same: "Not the same", failed: "Could not apply" };

// the window: a phone gets fewer, wider slots, so every bar keeps a readable value on it (rule 9)
const narrow = () => typeof matchMedia === "function" && matchMedia("(max-width: 600px)").matches;
const onResize = (f: () => void) => {
  if (typeof matchMedia !== "function") return () => {};
  const m = matchMedia("(max-width: 600px)");
  m.addEventListener("change", f);
  return () => m.removeEventListener("change", f);
};

export function Analytics() {
  const [now] = useState(Date.now);
  const [unit, setUnit] = useState<"hour" | "day">("hour");
  const [pick, setPick] = useState(-1);
  const phone = useSyncExternalStore(onResize, narrow, () => false);
  const hours = phone ? 24 : SHORT;
  const days = phone ? 14 : LONG;
  const ranges = { hour: { lo: floorHour(now) - (hours - 1) * HOUR, label: `Last ${hours} hours` },
    day: { lo: startOfDay(now - (days - 1) * DAY), label: `Last ${days} days` } };
  const r = ranges[unit];
  const ch = useQuery({ queryKey: ["changes", "since", r.lo], queryFn: () => api.changes(isoLocal(r.lo)) });
  const reads = useQuery({ queryKey: ["reads", r.lo], queryFn: () => api.reads(isoLocal(r.lo)) });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const plat = (id: string) => list.data?.find((p) => p.id === id)?.platform;

  const B = bins(r.lo, now, unit, ch.data?.counts?.by_hour ?? {}, cards.data ?? []);
  const last = B.map((b) => b.n + b.w > 0).lastIndexOf(true);
  const sel = pick >= 0 && pick < B.length && B[pick]!.n + B[pick]!.w > 0 ? pick : last;
  const choose = (u: "hour" | "day") => { setUnit(u); setPick(-1); };

  return (
    <div className="xwide">
      <Head>
        <div className="seg" role="group" aria-label="Range">
          <button type="button" aria-pressed={unit === "hour"} onClick={() => choose("hour")}>{ranges.hour.label}</button>
          <button type="button" aria-pressed={unit === "day"} onClick={() => choose("day")}>{ranges.day.label}</button>
        </div>
      </Head>

      <section className="card cc" aria-labelledby="c-hr">
        <h2 id="c-hr">Changes by {unit}</h2>
        <p className="cs">
          <span><span className="lgk y" /> In the ledger</span><span><span className="lgk w" /> Waits for you</span>
          <span>Pick a bar to see its changes.</span>
        </p>
        {ch.isError ? <State retry={() => void ch.refetch()}>Could not load the changes: {ch.error.message}</State>
          : <Bars bins={B} unit={unit} sel={sel} now={now} onPick={setPick} />}
        <BinList bin={sel >= 0 ? B[sel] : undefined} unit={unit} cards={cards.data ?? []} plat={plat} />
      </section>

      <div className="cgrid">
        <AgentsChart label={r.label} changes={ch.data?.counts?.by_who} reads={reads.data?.agents} list={list.data} loading={ch.isPending || reads.isPending} />
        <CardsChart label={r.label} answers={ch.data?.counts?.answers_by_type} cards={cards.data ?? []} loading={ch.isPending || cards.isPending} />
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
        {!B.some((b) => b.n + b.w) && <p className="nobar">No change in this range.</p>}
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
function BinList({ bin, unit, cards, plat }: { bin?: Bin; unit: "hour" | "day"; cards: Card[]; plat: (id: string) => string | null | undefined }) {
  const q = useQuery({
    queryKey: ["changes", "bin", bin?.lo, bin?.hi],
    queryFn: () => api.changes(isoLocal(bin!.lo), isoLocal(bin!.hi)),
    enabled: !!bin,
  });
  const all: Change[] = (q.data?.changes ?? []).filter((c) => bin && parseLocal(c.at) < bin.hi);
  // a yes that applied a write is that write: one row, the write, marked with the answer
  const wrote = new Set(all.filter((c) => c.change !== "answered" && c.card_id).map((c) => c.card_id));
  const answer = new Map(all.filter((c) => c.change === "answered").map((c) => [c.card_id, c]));
  const rows = all.filter((c) => c.change !== "answered" || !wrote.has(c.card_id));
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
                  <Face actor={who(c)} size={24} platform={c.who ? plat(c.who) : null} />
                  <span className="x"><b>{who(c).name}</b> proposed <span>{c.subject || c.title}</span></span>
                  <Link className="st w" to="/">Waits for you</Link>
                  <time>{c.at ? hm(parseLocal(c.at)) : ""}</time>
                </li>
              ))}
              {rows.map((c, i) => {
                const to = entryLink(c);
                const k = kindOfNoun(c.kind);
                const yes = c.card_id ? answer.get(c.card_id) : undefined;
                return (
                  <li key={i}>
                    <Face actor={who(c)} size={24} platform={c.by === "agent" && c.who ? plat(c.who) : null} />
                    <span className="x">
                      <b>{who(c).name}</b> {VERB[c.change] ?? c.change}{" "}
                      {to ? <Link className="chip" to={to}>{k && <Icon name={k.icon} />}<span>{c.entry}</span></Link> : <span>{c.entry}</span>}
                      <Diff c={c} />
                    </span>
                    <span className="st">
                      {c.answer ? ANSWER[c.answer] ?? c.answer
                        : yes ? <><Icon name="check" />Yes {yes.who === "owner" || yes.by === "owner" ? "here" : `in ${yes.who}`}</>
                        : c.card_id ? <><Icon name="check" />Yes</> : null}
                    </span>
                    <time>{hm(parseLocal(c.at))}</time>
                  </li>
                );
              })}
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
              <span className="who"><Face actor={{ key: x.id, kind: "agent", name: x.id }} size={24} platform={x.p?.platform} off={x.p?.revoked} /><span>{x.id}</span></span>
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

const TYPES: [string, string, IconName][] = [["fact", "New fact", "plus"], ["change", "Change", "pen"],
  ["commitment", "Commitment", "commitment"], ["conflict", "Conflict", "alert"]];

/** A waiting card's type, as the engine gives an answered one (changes() `type`). */
export function cardType(c: Card): string {
  const t = c.type ?? "belief";
  return t === "task" || t === "act" ? "commitment" : t === "identity" ? "conflict" : t === "retire" || t === "links" ? "change"
    : t === "belief" && c.existing ? "conflict" : t === "belief" && c.current ? "change" : "fact";
}

function CardsChart(p: { label: string; answers?: Record<string, Record<string, number>>; cards: Card[]; loading: boolean }) {
  const waiting: Record<string, number> = {};
  p.cards.forEach((c) => (waiting[cardType(c)] = (waiting[cardType(c)] ?? 0) + 1));
  // "not the same" is a no to the merge; "could not apply" was a yes that nothing could carry out. A conflict
  // is settled by either answer: it counts as a yes (v10).
  const rows = TYPES.map(([t, label, icon]) => {
    const a = p.answers?.[t] ?? {};
    const y = (a.yes ?? 0) + (a.failed ?? 0), n = (a.no ?? 0) + (a.not_same ?? 0);
    return { t, label, icon, y: t === "conflict" ? y + n : y, n: t === "conflict" ? 0 : n, wt: waiting[t] ?? 0 };
  });
  const max = Math.max(1, ...rows.map((x) => x.y + x.n + x.wt));
  const answered = rows.reduce((t, x) => t + x.y + x.n, 0);
  const waits = rows.reduce((t, x) => t + x.wt, 0);
  return (
    <Chart id="c-cards" title="Cards answered"
      legend={<><span><span className="lgk y" /> Yes</span><span><span className="lgk n" /> No</span><span><span className="lgk w" /> Waits for you</span>
        <span>{answered} answered · {waits} waiting</span></>}>
      {p.loading ? <State>Loading…</State> : !answered && !waits ? <State>No card in this range. A write Ken is not sure of becomes a card for you.</State> : (
        <div className="pb">
          {rows.map((x) => (
            <div key={x.t} className="rw">
              <span className="tyk"><Icon name={x.icon} />{x.label}</span>
              <span className="tr">
                <span className="pbar" style={w(x.y + x.n + x.wt, max, 80)} role="img" aria-label={`${x.y} yes, ${x.n} no, ${x.wt} waiting`}>
                  {x.y > 0 && <i className="y" style={{ flex: x.y }} />}
                  {x.n > 0 && <i className="n" style={{ flex: x.n }} />}
                  {x.wt > 0 && <i className="w" style={{ flex: x.wt }} />}
                </span>
                <span className="v">{x.y + x.n + x.wt}</span>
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
          {rows.map(([k, n]) => {
            const kind = kindOfNoun(k);
            return (
            <div key={k} className="rw">
              {kind ? <Link className="chip" to={`/ledger/${kind.seg}`}><Icon name={kind.icon} /><span>{kind.label}</span></Link>
                : <span className="chip"><Icon name="ledger" /><span>{k === "batch" ? "Set-up batches" : kindLabel(k)}</span></span>}
              <span className="tr"><span className="br" style={w(n, max, 85)} /><span className="v">{n}</span></span>
            </div>
            );
          })}
        </div>
      )}
    </Chart>
  );
}

function MostRead(p: { label: string; entries?: ReadsResult["entries"]; readers: string[]; loading: boolean }) {
  const rows = (p.entries ?? []).slice(0, 8);
  const max = Math.max(1, ...rows.map((x) => x.count));
  return (
    <Chart id="c-read" title="Most read"
      legend={<span>{p.label}{p.readers.length ? `, by ${p.readers.join(", ")}` : ""}. Asked for by name, or got in a list (world, tasks, find).</span>}>
      {p.loading ? <State>Loading…</State> : !rows.length ? <State>No agent read an entry in this range.</State> : (
        <div className="hb2">
          {rows.map((x) => {
            const k = x.kind ? kindOfNoun(x.kind) : undefined;
            return (
            <div key={`${x.kind}:${x.key}`} className="rw">
              {k ? <Link className="chip" title={x.entry} to={entryPath(k, x.key)}><Icon name={k.icon} /><span>{x.entry}</span></Link>
                : <span className="chip" title={x.entry}><span>{x.entry}</span></span>}
              <span className="tr" title={`${x.count - (x.served ?? 0)} by name, ${x.served ?? 0} in a list`}><span className="br" style={w(x.count, max, 85)} /><span className="v">{x.count}</span></span>
            </div>
            );
          })}
        </div>
      )}
    </Chart>
  );
}
