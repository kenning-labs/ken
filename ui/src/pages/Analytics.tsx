// Analytics: lanes across the ledger's life. One lane for each agent and one for you; each change a named mark at its
// time: an ink dot is in the ledger, a ring is a card you said no to, a blue pill waits for you. 3 or more changes of
// one lane close together are one span; a quiet gap over 3 h folds. A ledger older than 3 days (or with more rows
// than one read gives) shows one column a day in each lane. Under the lanes: what is in the ledger, and what the
// agents read most. Charts or tables. On a phone: a list by day.
// The data: changes since the start (every row, with counts), pending, GET /tokens, world and tasks for the
// ledger's size, reads. A long ledger asks changes for each day (counts only): the engine has no count by agent and day.
// ponytail: days are the browser's, as in time.ts.
import { useQueries, useQuery } from "@tanstack/react-query";
import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router";
import { type Card, type ChangesResult, type Principal, api, tokens } from "../api";
import { canRead } from "../agents/rights";
import "../analytics/analytics.css";
import { type Mark, YOU, axis, groups, marks as toMarks, place, scale, textW } from "../analytics/model";
import { entryPath, kindOfNoun } from "../ledger/data";
import { useTasks, useWorld } from "../ledger/shared";
import { type Actor, Face, State } from "../parts";
import { DAY, dayKey, hm, isoLocal, parseLocal, startOfDay } from "../time";
import { entryLink } from "./Agents";

const BEGIN = "2000-01-01";   // "since it began": every change the engine holds
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
const waitsW = (n: number) => `${n} ${n === 1 ? "waits" : "wait"} for you`;
const short = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });
const longDay = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });

const phoneQ = () => typeof matchMedia === "function" && matchMedia("(max-width: 899px)").matches;
const onPhone = (f: () => void) => {
  if (typeof matchMedia !== "function") return () => {};
  const m = matchMedia("(max-width: 899px)");
  m.addEventListener("change", f);
  return () => m.removeEventListener("change", f);
};

/** The first change the engine holds: the oldest row, or the oldest hour in the counts when the rows were cut. */
function firstAt(r: ChangesResult | undefined): number | null {
  if (r && !r.more && r.changes.length) return Math.min(...r.changes.map((c) => parseLocal(c.at)));
  const hours = Object.keys(r?.counts?.by_hour ?? {}).sort();
  return hours.length ? parseLocal(`${hours[0]}:00`) : null;
}

type Lane = { key: string; actor: Actor; sub: string; p?: Principal };

/** A count of what waits: a blue dot, to Home. */
const Waits = ({ n, children }: { n: number; children?: ReactNode }) => <Link className="w" to="/">{children ?? waitsW(n)}</Link>;

export function Analytics() {
  const [now] = useState(Date.now);
  const [view, setView] = useState<"chart" | "table">("chart");
  const [range, setRange] = useState(7);
  const phone = useSyncExternalStore(onPhone, phoneQ, () => false);
  const all = useQuery({ queryKey: ["changes", "all"], queryFn: () => api.changes(BEGIN) });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const agents = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const world = useWorld();
  const tasks = useTasks();
  const first = firstAt(all.data);
  const reads = useQuery({ queryKey: ["reads", "all", first], queryFn: () => api.reads(isoLocal(first!)), enabled: first !== null });
  const ms = toMarks(all.data?.changes ?? [], cards.data ?? []);
  const long = !!all.data && first !== null && (!!all.data.more || now - first > 3 * DAY);
  const ageDays = first === null ? 0 : Math.round((startOfDay(now) - startOfDay(first)) / DAY) + 1;
  const ranges = ageDays <= 7 ? [ageDays] : ageDays <= 30 ? [7, ageDays] : [7, 30];
  const days = Math.min(range, ranges[ranges.length - 1]!);

  if (all.isError) {
    return (
      <div className="anx">
        <div className="anbar"><span>Analytics did not load.</span></div>
        <State retry={() => void all.refetch()}>Your ledger is safe; nothing in it changed. {all.error.message}</State>
      </div>
    );
  }

  // the lanes: each agent with a token (a revoked one only with changes), then anyone else with changes, then you
  const lanesOf = (have: Set<string>): Lane[] => {
    const ps = [...(agents.data ?? [])].filter((p) => !p.revoked || have.has(p.id))
      .sort((a, b) => Math.max(0, ...b.tokens.map((t) => t.last_used_at ?? 0)) - Math.max(0, ...a.tokens.map((t) => t.last_used_at ?? 0)));
    const read = (id: string) => reads.data?.agents.find((a) => a.who === id)?.reads ?? 0;
    const sub = (p: Principal) => p.revoked ? "revoked" : !canRead(p.rights) ? "reads nothing" : plural(read(p.id), "read");
    const others = [...have].filter((k) => k !== YOU && !ps.some((p) => p.id === k)).sort();
    return [
      ...ps.map((p) => ({ key: p.id, actor: { key: p.id, kind: "agent" as const, name: p.id }, sub: sub(p), p })),
      ...others.map((k) => k === "ken" ? { key: k, actor: { key: k, kind: "ken" as const, name: "Ken" }, sub: "its own changes" }
        : k === "unknown" ? { key: k, actor: { key: k, kind: "unknown" as const, name: "Someone" }, sub: "not known" }
        : { key: k, actor: { key: k, kind: "agent" as const, name: k }, sub: plural(read(k), "read") }),
      { key: YOU, actor: { key: "you", kind: "you", name: "You" }, sub: "answers and changes" },
    ];
  };
  const lanes = lanesOf(new Set(ms.map((m) => m.lane)));
  const busy = lanes.filter((l) => l.key === YOU || ms.some((m) => m.lane === l.key));
  const idle = lanes.filter((l) => !busy.includes(l)).map((l) => l.key);

  const fromAgents = ms.filter((m) => m.lane !== YOU && m.lane !== "ken");
  const answered = ms.filter((m) => m.aAt !== undefined).length;
  const waiting = (cards.data ?? []).length;
  const kinds = ledgerKinds(world.data?.counts, tasks.data?.tasks.length);
  const entries = kinds.reduce((t, k) => t + k.n, 0);
  const loading = all.isPending || cards.isPending;
  const bar = loading ? "Loading…" : first === null ? "No changes yet" : `Since it began · ${short.format(first)}, ${hm(first)} · updated ${hm(all.dataUpdatedAt || now)}`;

  return (
    <div className="anx">
      <div className="anbar">
        <span>{bar}</span>
        {long && ranges.length > 1 && (
          <div className="seg" role="group" aria-label="Range">
            {ranges.map((n, i) => (
              <button key={n} type="button" aria-pressed={days === n} onClick={() => setRange(n)}>{i && n === ageDays ? `All · ${n} days` : `${n} days`}</button>
            ))}
          </div>
        )}
        <div className="seg vw" role="group" aria-label="View">
          <button type="button" aria-pressed={view === "chart"} onClick={() => setView("chart")}>Charts</button>
          <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")}>Tables</button>
        </div>
      </div>

      {loading ? <State>Loading the ledger's changes…</State> : (
        <>
          <p className="lede">
            {first === null ? "The ledger has no changes yet. When your agents send changes, each one shows here, with your answer." : (
              <>Since {short.format(first)} at {hm(first)} your agents made <b>{plural(fromAgents.length, "change")}</b>
                {world.data && <>, and the ledger holds <b>{plural(entries, "entry", "entries")}</b></>}.
                {" "}You answered {answered}{waiting > 0 && <>; <Waits n={waiting} /></>}.</>
            )}
          </p>
          {all.data?.more && !long && <p className="hnt">Only the newest 200 changes are drawn.</p>}
          {first !== null && view === "chart" && !phone && (
            <p className="lgd" aria-hidden="true">
              {long ? <><span><i className="sq" />In the ledger</span><span><i className="sq n" />You said no</span><span><i className="sq wt" />Waits for you</span><span>One column a day</span></>
                : <><span><i className="dot" />In the ledger</span><span><i className="dot no" />You said no</span><span><i className="pill" />Waits for you</span></>}
            </p>
          )}
          <h2 className="sr-only">Changes over time: one lane for each agent, and one for you</h2>
          {first === null ? null
            : long ? <Days lanes={lanesOf(new Set([...(agents.data ?? []).map((p) => p.id), ...ms.map((m) => m.lane)]))} days={days} now={now} cards={cards.data ?? []} view={view} phone={phone} />
            : view === "table" ? <ChangeTable ms={ms} />
            : phone ? <DayList ms={ms} now={now} />
            : <Lanes lanes={busy} ms={ms} now={now} />}
          {first !== null && !long && view === "chart" && idle.length > 0 && <p className="hnt">No changes from {list(idle)}.</p>}
          <Lower kinds={kinds} entries={entries} view={view} reads={reads.data?.entries} loading={world.isPending || reads.isPending} />
        </>
      )}
    </div>
  );
}

/** "a, b and c" */
const list = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : xs[0] ?? "");

/** "Rules", "Commitments", … with their counts: the world's counts, and the commitments from tasks. */
function ledgerKinds(counts: Record<string, number> | undefined, commitments: number | undefined) {
  if (!counts) return [];
  return [["tasks", commitments ?? 0] as const, ...Object.entries(counts)].map(([ns, n]) => ({ ns, n, k: kindOfNoun(ns) }))
    .filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
}

const ansW = (m: Mark) => m.ans === "wait" ? "waits for you" : m.ans === "applied" ? "applied at once"
  : `you said ${m.ans}${m.aAt !== undefined && m.aAt !== m.at ? ` at ${hm(m.aAt)}` : ""}`;
const nameOf = (lane: string) => (lane === YOU ? "you" : lane === "ken" ? "Ken" : lane === "unknown" ? "someone" : lane);
const tip = (m: Mark) => `${hm(m.at)} · ${nameOf(m.lane)} ${m.verb} ${m.entry} · ${ansW(m)}`;

// ── the short ledger: named marks on the lanes ──
function Lanes({ lanes, ms, now }: { lanes: Lane[]; ms: Mark[]; now: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [pick, setPick] = useState<string | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [hw, tw] = width >= 1060 ? [176, 150] : [150, 128];
  const W = Math.max(200, width - hw - tw - 16);
  const sc = scale([...ms.map((m) => m.at), ...ms.flatMap((m) => (m.aAt === undefined ? [] : [m.aAt])), now], W);
  const picked = pick ? ms.filter((m) => pick.split(",").includes(m.id)) : [];

  // the axis: now, each day's start, the folds, then the hours that fit
  const mids: number[] = [];
  sc.segs.forEach((g) => { for (let t = startOfDay(g.lo) + DAY; t <= g.hi; t += DAY) mids.push(t); });
  const labels = axis(W, [
    { x: W, t: `now ${hm(now)}`, al: "e", now: true },
    { x: 0, t: short.format(sc.segs[0]!.lo), al: "s" },
    ...mids.map((t) => ({ x: sc.x(t), t: short.format(t) })),
    ...sc.folds.map((f) => ({ x: f.x + f.w / 2, t: `${Math.round(f.gap / 3_600_000)} h quiet` })),
    ...sc.segs.flatMap((g) => {
      const out = [];
      for (let t = Math.ceil(g.lo / 3_600_000) * 3_600_000; t <= g.hi; t += 3_600_000) if (!mids.includes(t)) out.push({ x: sc.x(t), t: hm(t) });
      return out;
    }),
  ]);

  // arrows move through the marks in time order; Esc closes the pick
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pick) return setPick(null);
    const all = [...(box.current?.querySelectorAll<HTMLButtonElement>(".mk") ?? [])].sort((a, b) => +a.dataset.x! - +b.dataset.x!);
    const i = all.indexOf(e.target as HTMLButtonElement);
    if (i < 0 || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
    e.preventDefault();
    all[Math.max(0, Math.min(all.length - 1, i + (e.key === "ArrowRight" ? 1 : -1)))]?.focus();
  };

  return (
    <>
      <div className="lanes" ref={box} style={{ "--hw": `${hw}px`, "--tw": `${tw}px` } as CSSProperties} onKeyDown={keys}>
        {width > 0 && lanes.map((l) => {
          const mine = ms.filter((m) => m.lane === l.key);
          const gs = groups(mine);
          const items = gs.map((g) => {
            const x = sc.x(g[0]!.at), x2 = sc.x(g[g.length - 1]!.at);
            const lb = label(g);
            const w0 = g.length > 1 ? x2 - x + 8 : 8;
            return { x, x2, w0, w: w0 + 6 + textW(lb) + (g[0]!.ans === "wait" ? 22 : 6), wait: g[0]!.ans === "wait", g, lb };
          });
          const { at, rows } = place(items, W);
          const Y = [["50%"], ["30%", "70%"], ["22%", "50%", "78%"]][rows - 1]!;
          const n = mine.filter((m) => l.key !== YOU || m.aAt === undefined).length;
          const waits = mine.filter((m) => m.ans === "wait").length;
          const answers = l.key === YOU ? ms.filter((m) => m.aAt !== undefined) : [];
          return (
            <div key={l.key} className={l.key === YOU ? "lane you" : "lane"}>
              <div className="lnh">
                <Face actor={l.actor} size={24} platform={l.p?.platform} off={l.p?.revoked} />
                <span>
                  {l.p ? <Link to={`/agents/${encodeURIComponent(l.key)}`}><b>{l.actor.name}</b></Link> : <b>{l.actor.name}</b>}
                  <small>{l.sub}</small>
                </span>
              </div>
              <div className="lp" style={{ height: [44, 64, 84][rows - 1] }}>
                {answers.map((m) => (
                  <i key={`a${m.id}`} className={`an1 ${m.ans === "no" ? "no" : ""}`} style={{ left: sc.x(m.aAt!) }}
                    title={`${hm(m.aAt!)} · you said ${m.ans === "no" ? "no" : "yes"}: ${m.entry}`} />
                ))}
                {items.map((it, i) => {
                  const k = it.g.map((m) => m.id).join(",");
                  const { row, flip, label: showLb } = at[i]!;
                  const t = it.g.length > 1 ? `${hm(it.g[0]!.at)}–${hm(it.g[it.g.length - 1]!.at)} · ${nameOf(l.key)}: ${it.lb}` : tip(it.g[0]!);
                  return (
                    <button key={k} type="button" className={`mk ${it.g.length > 1 ? "ses" : it.g[0]!.ans}${flip ? " flip" : ""}${showLb ? "" : " nolab"}`}
                      data-x={it.x} aria-pressed={pick === k} aria-label={t} title={t} onClick={() => setPick(pick === k ? null : k)}
                      style={{ "--x": `${flip ? it.x2 : it.x}px`, "--y": Y[row] } as CSSProperties}>
                      {it.g.length > 1 ? (
                        <span className="sp" style={{ width: it.x2 - it.x + 8 }}>
                          {it.g.map((m) => <i key={m.id} className={m.ans} style={{ left: sc.x(m.at) - it.x }} />)}
                        </span>
                      ) : <i />}
                      <span className="lb">{it.lb}</span>
                    </button>
                  );
                })}
                {!mine.length && !answers.length && <span className="nil">{l.p?.revoked ? "Revoked" : "No changes"}</span>}
              </div>
              <div className="lt">
                {l.key === YOU ? (
                  <><b>{plural(answers.length, "answer")}</b><span>{answers.filter((m) => m.ans !== "no").length} yes · {answers.filter((m) => m.ans === "no").length} no</span></>
                ) : n ? (
                  <><b>{plural(n, "change")}</b>{waits > 0 && <span><Waits n={waits} /></span>}</>
                ) : "no changes"}
              </div>
            </div>
          );
        })}
        <div className="ovl" aria-hidden="true">
          {sc.folds.map((f) => <span key={f.x} className="fold" style={{ left: f.x, width: f.w }} />)}
          {mids.map((t) => <span key={t} className="mdl" style={{ left: sc.x(t) }} />)}
          <span className="nwl" style={{ left: sc.x(now) }} />
        </div>
        <div className="xa" aria-hidden="true">
          {labels.map((l) => <span key={`${l.x}${l.t}`} className={`${l.al ?? ""}${l.now ? " now" : ""}`} style={{ left: l.x }}>{l.t}</span>)}
        </div>
      </div>
      <div className="dt" role="region" aria-label="The picked changes" aria-live="polite">
        {picked.length ? <Picked ms={picked} onClose={() => setPick(null)} /> : <p className="hnt">Pick a change to see it. The arrow keys move between changes; Esc closes.</p>}
      </div>
    </>
  );
}

/** The name on a mark: what it changed, or "6 changes" for a span. A card that waits asks: "Ines?" */
function label(g: Mark[]): string {
  if (g.length > 1) return plural(g.length, "change");
  const m = g[0]!;
  return m.ans === "wait" ? `${m.entry}?` : m.entry;
}

function Picked({ ms, onClose }: { ms: Mark[]; onClose: () => void }) {
  const t1 = ms[0]!.at, t2 = ms[ms.length - 1]!.at;
  const by = (a: Mark["ans"][]) => ms.filter((m) => a.includes(m.ans)).length;
  const sum = ms.length > 1 ? [`${ms.length} changes`, by(["yes", "applied"]) && `${by(["yes", "applied"])} in the ledger`, by(["no"]) && `${by(["no"])} no`,
    by(["wait"]) && waitsW(by(["wait"]))].filter(Boolean).join(" · ")
    : ms[0]!.ans === "wait" ? "Waits for you" : ms[0]!.ans === "no" ? "You said no: nothing went into the ledger" : "In the ledger";
  return (
    <>
      <div className="dth">
        <h3>{nameOf(ms[0]!.lane) === "you" ? "You" : nameOf(ms[0]!.lane)} · {short.format(t1)}, {hm(t1)}{t2 > t1 ? `–${hm(t2)}` : ""}</h3>
        <p>{sum}</p>
        <button type="button" className="lnk" onClick={onClose}>Close</button>
      </div>
      <ul className="rows">{ms.map((m) => <ChangeRow key={m.id} m={m} />)}</ul>
    </>
  );
}

function ChangeRow({ m }: { m: Mark }) {
  const to = m.ans === "wait" ? "/" : m.c && m.ans !== "no" ? entryLink(m.c) : undefined;
  const actor: Actor = m.lane === YOU ? { key: "you", kind: "you", name: "You" } : m.lane === "ken" ? { key: "ken", kind: "ken", name: "Ken" }
    : { key: m.lane, kind: m.lane === "unknown" ? "unknown" : "agent", name: m.lane === "unknown" ? "Someone" : m.lane };
  return (
    <li>
      <Face actor={actor} size={20} />
      <span><b>{actor.name}</b> {m.verb} {to ? <Link to={to}>{m.entry}</Link> : m.entry}</span>
      <span className="when">{hm(m.at)} · {m.ans === "wait" ? <Waits n={1}>waits for you</Waits> : ansW(m)}</span>
    </li>
  );
}

/** A phone: the changes as a list, by day, newest first. */
function DayList({ ms, now }: { ms: Mark[]; now: number }) {
  const ds = [...new Set(ms.map((m) => dayKey(m.at)))].sort().reverse();
  return (
    <div className="days">
      {ds.map((d) => (
        <section key={d}>
          <h3>{dayKey(now) === d ? "Today" : longDay.format(parseLocal(d))}</h3>
          <ul className="rows">{ms.filter((m) => dayKey(m.at) === d).reverse().map((m) => <ChangeRow key={m.id} m={m} />)}</ul>
        </section>
      ))}
    </div>
  );
}

function ChangeTable({ ms }: { ms: Mark[] }) {
  return (
    <div className="tblx">
      <table className="tbl">
        <thead><tr><th>When</th><th>Who</th><th>Change</th><th>Answer</th></tr></thead>
        <tbody>
          {[...ms].reverse().map((m) => (
            <tr key={m.id}>
              <td className="nw">{short.format(m.at)}, {hm(m.at)}</td>
              <td className="nw">{nameOf(m.lane)}</td>
              <td>{m.verb} {m.entry}</td>
              <td className="nw">{m.ans === "wait" ? <Waits n={1}>Waits for you</Waits> : ansW(m)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── a long ledger: one column a day in each lane, from one changes() read for each day ──
type Cell = { yes: number; no: number; wait: number };
function Days({ lanes, days, now, cards, view, phone }: { lanes: Lane[]; days: number; now: number; cards: Card[]; view: "chart" | "table"; phone: boolean }) {
  const starts = Array.from({ length: days }, (_, i) => startOfDay(now) - (days - 1 - i) * DAY);
  const qs = useQueries({
    queries: starts.map((lo) => ({ queryKey: ["changes", "day", lo], queryFn: () => api.changes(isoLocal(lo), isoLocal(Math.min(lo + DAY, now))), staleTime: lo + DAY < now ? Infinity : 0 })),
  });
  const [pick, setPick] = useState<string | null>(null);
  const cell = (i: number, lane: string): Cell => {
    const c = qs[i]?.data?.counts;
    const wait = cards.filter((k) => (k.who ?? "unknown") === lane && k.at && dayKey(parseLocal(k.at)) === dayKey(starts[i]!)).length;
    if (lane === YOU) {
      const a = Object.values(c?.answers ?? {});
      return { yes: a.reduce((t, x) => t + (x.yes ?? 0), 0), no: a.reduce((t, x) => t + (x.no ?? 0) + (x.not_same ?? 0), 0), wait: 0 };
    }
    const a = c?.answers?.[lane] ?? {};
    return { yes: c?.by_who?.[lane] ?? 0, no: (a.no ?? 0) + (a.not_same ?? 0), wait };
  };
  if (qs.some((q) => q.isPending)) return <State>Loading {days} days…</State>;
  const failed = qs.find((q) => q.isError);
  if (failed) return <State retry={() => qs.forEach((q) => q.isError && void q.refetch())}>Could not load a day: {failed.error?.message}</State>;
  const every = lanes.map((l) => ({ l, cells: starts.map((_, i) => cell(i, l.key)) }));
  const grid = every.filter((g) => g.l.key === YOU || g.cells.some((c) => c.yes + c.no + c.wait > 0));
  const idle = every.filter((g) => !grid.includes(g)).map((g) => g.l.key);
  const tot = (cs: Cell[], k: keyof Cell) => cs.reduce((t, c) => t + c[k], 0);
  if (view === "table" || phone) {
    return (
      <div className="tblx">
        <table className="tbl">
          <thead><tr><th>Day</th><th className="num">Changes</th><th className="num">In the ledger</th><th className="num">No</th><th className="num">Waits for you</th></tr></thead>
          <tbody>
            {[...starts].reverse().map((d) => {
              const i = starts.indexOf(d);
              const cs = grid.filter((g) => g.l.key !== YOU).map((g) => g.cells[i]!);
              return (
                <tr key={d}><td className="nw">{short.format(d)}</td><td className="num">{tot(cs, "yes") + tot(cs, "no") + tot(cs, "wait")}</td>
                  <td className="num">{tot(cs, "yes")}</td><td className="num">{tot(cs, "no")}</td><td className="num">{tot(cs, "wait")}</td></tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }
  const mx = Math.max(1, ...grid.flatMap((g) => g.cells.map((c) => c.yes + c.no + c.wait)));
  const h = (v: number) => `${Math.max(2, Math.round((v / mx) * 32))}px`;
  const [pl, pi] = (pick ?? ":").split(":");
  const pc = pick ? grid.find((g) => g.l.key === pl)?.cells[+pi!] : undefined;
  return (
    <>
      <div className="lanes long" style={{ "--hw": "176px", "--tw": "150px" } as CSSProperties}>
        {grid.map(({ l, cells }) => (
          <div key={l.key} className={l.key === YOU ? "lane you" : "lane"}>
            <div className="lnh">
              <Face actor={l.actor} size={24} platform={l.p?.platform} off={l.p?.revoked} />
              <span>{l.p ? <Link to={`/agents/${encodeURIComponent(l.key)}`}><b>{l.actor.name}</b></Link> : <b>{l.actor.name}</b>}<small>{l.sub}</small></span>
            </div>
            <div className="lp stp" style={{ "--n": days } as CSSProperties}>
              {cells.map((c, i) => c.yes + c.no + c.wait === 0 ? <span key={i} /> : (
                <button key={i} type="button" className="dc" aria-pressed={pick === `${l.key}:${i}`} onClick={() => setPick(pick === `${l.key}:${i}` ? null : `${l.key}:${i}`)}
                  title={`${short.format(starts[i]!)} · ${nameOf(l.key)}: ${c.yes} in the ledger, ${c.no} no${c.wait ? `, ${waitsW(c.wait)}` : ""}`}
                  aria-label={`${short.format(starts[i]!)} · ${nameOf(l.key)}: ${c.yes} in the ledger, ${c.no} no${c.wait ? `, ${waitsW(c.wait)}` : ""}`}>
                  {c.yes > 0 && <i className="y" style={{ height: h(c.yes) }} />}
                  {c.no > 0 && <i className="n" style={{ height: h(c.no) }} />}
                  {c.wait > 0 && <i className="wt" style={{ height: h(c.wait) }} />}
                </button>
              ))}
            </div>
            <div className="lt">
              {l.key === YOU ? <><b>{plural(tot(cells, "yes") + tot(cells, "no"), "answer")}</b><span>{tot(cells, "yes")} yes · {tot(cells, "no")} no</span></>
                : <><b>{plural(tot(cells, "yes") + tot(cells, "no") + tot(cells, "wait"), "change")}</b>{tot(cells, "wait") > 0 && <span><Waits n={tot(cells, "wait")} /></span>}</>}
            </div>
          </div>
        ))}
        <div className="xa dx" aria-hidden="true" style={{ "--n": days } as CSSProperties}>
          {starts.map((d, i) => <span key={d}>{i === days - 1 ? "today" : days <= 10 || new Date(d).getDay() === 1 ? short.format(d).slice(4) : ""}</span>)}
        </div>
      </div>
      {idle.length > 0 && <p className="hnt">No changes in these days from {list(idle)}.</p>}
      <div className="dt" role="region" aria-label="The picked day" aria-live="polite">
        {pc ? (
          <div className="dth">
            <h3>{pl === YOU ? "You" : pl} · {short.format(starts[+pi!]!)}</h3>
            <p>{pc.yes} in the ledger · {pc.no} no{pc.wait ? ` · ${waitsW(pc.wait)}` : ""}</p>
            {pl !== YOU && <Link className="lnk" to={`/ledger/commitments?by=${encodeURIComponent(pl!)}`}>Changed by {pl} in the Ledger</Link>}
            <button type="button" className="lnk" onClick={() => setPick(null)}>Close</button>
          </div>
        ) : <p className="hnt">Pick a day to see it.</p>}
      </div>
    </>
  );
}

// ── the lower row: what is in the ledger, and what the agents read most ──
function Lower(p: { kinds: ReturnType<typeof ledgerKinds>; entries: number; view: "chart" | "table"; reads?: { entry: string; kind: string | null; key: string; count: number }[]; loading: boolean }) {
  const most = (p.reads ?? []).slice(0, 8);
  const bars = (rows: { key: string; name: ReactNode; n: number }[]) => {
    const mx = Math.max(1, ...rows.map((r) => r.n));
    return p.view === "table" ? (
      <table className="tbl"><tbody>{rows.map((r) => <tr key={r.key}><td>{r.name}</td><td className="num">{r.n.toLocaleString("en-GB")}</td></tr>)}</tbody></table>
    ) : (
      <ul className="hb">{rows.map((r) => <li key={r.key}><span className="nm">{r.name}</span><span className="tr"><i style={{ width: `${(r.n / mx) * 72}%` }} /><b>{r.n.toLocaleString("en-GB")}</b></span></li>)}</ul>
    );
  };
  return (
    <div className="two">
      <section>
        <h2>What's in the ledger <span>· {plural(p.entries, "entry", "entries")}</span></h2>
        {p.loading && !p.kinds.length ? <State>Loading…</State> : !p.kinds.length ? <p className="hnt">Nothing in the ledger yet.</p>
          : bars(p.kinds.map((k) => ({ key: k.ns, n: k.n, name: k.k ? <Link to={`/ledger/${k.k.seg}`}>{k.k.label}</Link> : k.ns })))}
      </section>
      <section>
        <h2>Most read by agents <span>· since it began</span></h2>
        {p.loading && !most.length ? <State>Loading…</State> : !most.length ? <p className="hnt">Your agents have not asked for an entry by name yet.</p>
          : bars(most.map((r) => {
            const k = r.kind ? kindOfNoun(r.kind) : undefined;
            return { key: `${r.kind}:${r.key}`, n: r.count, name: k ? <Link to={entryPath(k, r.key)}>{r.entry}</Link> : r.entry };
          }))}
      </section>
    </div>
  );
}
