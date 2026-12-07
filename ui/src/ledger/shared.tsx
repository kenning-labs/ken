// The parts every Ledger page shares: the reads (one query each, cached between pages), the Done tick,
// what a decision or a rule affects, who read an entry, the empty state of a kind, and a field of a defined kind.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, tokens } from "../api";
import { Face, Icon, toast } from "../parts";
import { DAY, isoLocal, parseLocal, shortDate, startOfDay } from "../time";
import { type Field, type Kind, type Ruling, type Task, type World, entryPath, keyOf, kindOfNoun, ledger, person, readersOf } from "./data";

export const useWorld = () => useQuery({ queryKey: ["world"], queryFn: ledger.world });
export const useTasks = () => useQuery({ queryKey: ["tasks", "all"], queryFn: ledger.tasks });
/** Who read Ken in the last 30 days: the read log keeps 90. */
export function useReads() {
  const [since] = useState(() => isoLocal(startOfDay(Date.now() - 30 * DAY)));
  return { since, ...useQuery({ queryKey: ["reads", "ledger", since], queryFn: () => ledger.reads(since), staleTime: 60_000 }) };
}
/** The agents and their rights, from the owner's token list: the Shell's query, shared. */
export const useAgents = () => useQuery({ queryKey: ["tokens"], queryFn: tokens.list, staleTime: 60_000 });

/** Mark a commitment done: your own tick, so it lands without a card. The row stays where it is. */
export function useDone() {
  const qc = useQueryClient();
  const [ticks, setTicks] = useState<Record<string, true>>({});
  const tick = (t: Task) => {
    setTicks((s) => ({ ...s, [t.id]: true }));
    api.completeTask(t.id).then((r) => {
      if (r.outcome === "completed") toast(`Marked done: ${t.text}`);
      else if (r.outcome === "queued") toast("Ken marks it done when its engine runs.");
      else if (r.outcome === "pending") toast("Ken asks you first: see Home.");
      else throw new Error(r.text || r.outcome);
    }).catch((e: Error) => {
      setTicks((s) => {
        const rest = { ...s };
        delete rest[t.id];
        return rest;
      });
      toast(`Could not mark it done: ${e.message}`);
    }).finally(() => {
      void qc.invalidateQueries({ queryKey: ["tasks"] });
      void qc.invalidateQueries({ queryKey: ["changes"] });   // the entry's History
    });
  };
  return { done: (t: Task) => t.status === "done" || !!ticks[t.id], tick };
}

/** A kind with nothing in it: what fills it, in plain words. */
export function Empty({ k, children }: { k: Kind; children: string }) {
  return (
    <div className="lemp" role="status">
      <span className="ktile sm"><Icon name={k.icon} /></span>
      <p><b>No {k.label.toLowerCase()} yet.</b> {children}</p>
    </div>
  );
}

/** Links to what a decision or a rule affects; none: it holds for every agent. */
export function AffectChips({ r }: { r: Ruling }) {
  if (!r.affects.length) return <span className="chips"><span className="chip"><Icon name="agents" /><span>Every agent</span></span></span>;
  return (
    <span className="chips">
      {r.affects.map((a) => {
        const k = kindOfNoun(a.kind);
        return k ? (
          <Link key={`${a.kind}:${a.name}`} className={`chip${k.seg === "people" ? " p" : ""}`} to={entryPath(k, a.name)}>
            {k.seg === "people" ? <Face actor={person(a.name)} size={20} /> : <Icon name={k.icon} />}<span>{a.name}</span>
          </Link>
        ) : <span key={`${a.kind}:${a.name}`} className="chip"><span>{a.name}</span></span>;
      })}
    </span>
  );
}

/** Every agent that may read the entry's kind, with its face and how many times it read the entry since the
 *  reads' start (0 in muted text): by name, or in a list answer (world, tasks, find). The hint says how many
 *  of each. `id` is the world row's id ("decisions.no_video"). */
export function Readers({ id, name, ns, compact }: { id?: string; name: string; ns: string; compact?: boolean }) {
  const reads = useReads();
  const agents = useAgents();
  if (reads.isPending || agents.isPending) return <span className="dim">…</span>;
  if (reads.isError) return <span className="dim">Not known</span>;
  const key = id ? id.slice(id.indexOf(".") + 1) : keyOf(name);
  const rs = readersOf(key, ns, reads.data.agents, agents.data ?? [], reads.data.served);
  if (!rs.length) return <span className="dim">No agent may read it</span>;
  const since = shortDate(parseLocal(reads.since));
  const said = (r: (typeof rs)[number]) => `${r.who}${r.revoked ? ", revoked" : ""}`;
  const count = (r: (typeof rs)[number]) => `${r.n} ${r.n === 1 ? "read" : "reads"}${r.listed ? ` (${r.n - r.listed} by name, ${r.listed} in a list)` : ""}`;
  return (
    <span className={`rdrs${compact ? "" : " col"}`} role="img"
      aria-label={`Read by ${rs.map((r) => `${said(r)}: ${count(r)}`).join("; ")} since ${since}`}>
      {rs.map((r) => (
        <span key={r.who} className={`rdr${r.n ? "" : " off"}`} title={`${said(r)}: ${count(r)} since ${since}`}>
          <Face actor={{ key: `agent:${r.who}`, kind: "agent", name: r.who }} size={20} /><b>{r.n}</b>
          {!compact && <span className="nm">{said(r)}</span>}
        </span>
      ))}
    </span>
  );
}

/** One field of a record of a defined kind: a ref links to its record, a url opens, a date reads as a day. */
export function FieldValue({ f, v, world }: { f: Field; v?: string; world?: World }) {
  if (!v) return <span className="dim">None</span>;
  if (f.type === "url") return /^https?:\/\//i.test(v) ? <a href={v} target="_blank" rel="noreferrer">{v.replace(/^https?:\/\//i, "")}</a> : <>{v}</>;
  if (f.type === "date") return <time dateTime={v}>{shortDate(parseLocal(v))}</time>;
  if (f.type !== "ref") return <>{v}</>;
  const dot = v.indexOf(".");
  const k = kindOfNoun(v.slice(0, dot), world);
  const name = v.slice(dot + 1).replaceAll("_", " ");
  return k ? (
    <span className="chips"><Link className="chip" to={entryPath(k, name)}><Icon name={k.icon} /><span>{name}</span></Link></span>
  ) : <>{name}</>;
}
