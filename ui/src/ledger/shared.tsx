// The parts every Ledger page shares: the reads (one query each, cached between pages), the Done tick,
// what a decision or a rule affects, who read an entry, and the empty state of a kind.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api } from "../api";
import { Face, Icon, toast } from "../parts";
import { DAY, isoLocal, parseLocal, shortDate, startOfDay } from "../time";
import { type Kind, type Ruling, type Task, entryPath, kindOfNoun, ledger, person, readersOf } from "./data";

export const useWorld = () => useQuery({ queryKey: ["world"], queryFn: ledger.world });
export const useTasks = () => useQuery({ queryKey: ["tasks", "all"], queryFn: ledger.tasks });
/** Who read Ken in the last 30 days: the read log keeps 90. */
export function useReads() {
  const [since] = useState(() => isoLocal(startOfDay(Date.now() - 30 * DAY)));
  return { since, ...useQuery({ queryKey: ["reads", "ledger", since], queryFn: () => ledger.reads(since), staleTime: 60_000 }) };
}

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
    }).finally(() => void qc.invalidateQueries({ queryKey: ["tasks"] }));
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

/** Links to what a decision or a rule affects. */
export function AffectChips({ r }: { r: Ruling }) {
  if (!r.affects.length) return <span className="dim">Names nothing yet</span>;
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

/** The agents that read an entry, each with its face and how many of its reads returned it. */
export function Readers({ name, ns, compact }: { name: string; ns: string; compact?: boolean }) {
  const reads = useReads();
  if (reads.isPending) return <span className="dim">…</span>;
  if (reads.isError) return <span className="dim">Not known</span>;
  const rs = readersOf(name, ns, reads.data.agents);
  if (!rs.length) return <span className="dim">{compact ? "None yet" : `No agent read it since ${shortDate(parseLocal(reads.since))}`}</span>;
  return (
    <span className={`rdrs${compact ? "" : " col"}`} role="img" aria-label={`Read by ${rs.map((r) => `${r.who}, ${r.n} ${r.n === 1 ? "read" : "reads"}`).join("; ")}`}>
      {rs.map((r) => (
        <span key={r.who} className="rdr" title={`${r.who}: ${r.n} ${r.n === 1 ? "read" : "reads"} since ${shortDate(parseLocal(reads.since))}`}>
          <Face actor={{ key: `agent:${r.who}`, kind: "agent", name: r.who }} size={20} /><b>{r.n}</b>{!compact && <span className="nm">{r.who}</span>}
        </span>
      ))}
    </span>
  );
}

