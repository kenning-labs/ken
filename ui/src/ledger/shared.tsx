// The parts every Ledger page shares: the reads (one query each, cached between pages), the Done tick, a link to
// an entry (it opens the peek), what a decision or a rule affects, who read an entry, the empty state of a kind,
// and a field of a defined kind.
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, createContext, useContext, useState } from "react";
import { Link } from "react-router";
import { type Commitment, api, tokens } from "../api";
import { YOU } from "../home/model";
import { type Actor, Face, toast } from "../parts";
import { DAY, isoLocal, parseLocal, shortDate, startOfDay } from "../time";
import { type Field, type Kind, type Ruling, type Task, type World, entryPath, keyOf, kindOfNoun, ledger, readersOf } from "./data";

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
  return <p className="lemp" role="status"><b>No {k.label.toLowerCase()} yet.</b> {children}</p>;
}

/** Who opens the peek: EntryPeek, on the Ledger, Home and Ask. None (inside Ask's own peek): an entry's link opens its page. */
export const PeekLinks = createContext<{ open: (k: Kind, key: string, el: HTMLElement) => void } | null>(null);

/** An entry's name: a click opens it in the peek; Cmd/Ctrl-click, Shift-click or a middle click opens its page. */
export function EntryLink({ k, name, className, children }: { k: Kind; name: string; className?: string; children?: ReactNode }) {
  const pk = useContext(PeekLinks);
  return (
    <Link className={className} to={entryPath(k, name)} onClick={(e) => {
      if (!pk || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      pk.open(k, name, e.currentTarget);
    }}>{children ?? name}</Link>
  );
}

/** What a decision or a rule affects: links in a line, or one a line; none: it holds for every agent. */
export function Affects({ r, lines }: { r: Ruling; lines?: boolean }) {
  if (!r.affects.length) return <span className="dim">Every agent</span>;
  return (
    <span className="aff">
      {r.affects.map((a, i) => {
        const k = kindOfNoun(a.kind);
        return (
          <span key={`${a.kind}:${a.name}`} className={lines ? "eli" : undefined}>
            {i > 0 && !lines && ", "}{k ? <EntryLink k={k} name={a.name} /> : a.name}
          </span>
        );
      })}
    </span>
  );
}

/** Every agent that may read the entry's kind, with its face and how many times it looked the entry up by
 *  name since the reads' start (0 in muted text): a count each in a row (`compact`), or a name and its reads a line. `id` is the world row's id ("decisions.no_video"). */
export function Readers({ id, name, ns, compact }: { id?: string; name: string; ns: string; compact?: boolean }) {
  const reads = useReads();
  const agents = useAgents();
  if (reads.isPending || agents.isPending) return <span className="dim">…</span>;
  if (reads.isError) return <span className="dim">Not known</span>;
  const key = id ? id.slice(id.indexOf(".") + 1) : keyOf(name);
  const rs = readersOf(key, ns, reads.data.agents, agents.data ?? []);
  if (!rs.length) return <span className="dim">No agent may read it</span>;
  const since = shortDate(parseLocal(reads.since));
  const said = (r: (typeof rs)[number]) => `${r.who}${r.revoked ? ", revoked" : ""}`;
  return (
    <span className={`rdrs${compact ? "" : " col"}`} role="img"
      aria-label={`Read by ${rs.map((r) => `${said(r)}: ${r.n} ${r.n === 1 ? "read" : "reads"}`).join("; ")} since ${since}`}>
      {rs.map((r) => (
        <span key={r.who} className={`rdr${r.n ? "" : " off"}`} title={`${said(r)}: ${r.n} ${r.n === 1 ? "read" : "reads"} since ${since}`}>
          <Face actor={{ key: `agent:${r.who}`, kind: "agent", name: r.who }} size={compact ? 16 : 18} />
          {compact ? <b>{r.n}</b> : <><span className="nm">{said(r)}</span><span className="dim">{r.n ? `${r.n} ${r.n === 1 ? "read" : "reads"}` : "not yet"}</span></>}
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
  return k ? <EntryLink k={k} name={name} /> : <>{name}</>;
}

/** Who does a commitment, as a menu on its row: you or a live agent. The trigger is the owner's name. A pick is your
 *  own edit (assign_task, provenance user); the rows show it at once, in every list, with no refetch: a tick's row
 *  stays where it is. The agent reads its commitments with tasks(mine=true) at its next call. */
export function AssignMenu({ t, owner }: { t: Pick<Commitment, "id" | "text" | "owner" | "owner_type">; owner: Actor }) {
  const qc = useQueryClient();
  const agents = (useAgents().data ?? []).filter((a) => !a.revoked);
  const now = !t.owner ? "me" : t.owner_type === "agent" ? `principal:${t.owner}` : "";
  const give = (to: string) => {
    const id = to === "me" ? null : to.slice("principal:".length);
    ledger.assign(t.id, to).then((r) => {
      if (r.outcome === "queued") return toast("Ken saves it when its engine runs.");
      if (r.outcome === "pending") {
        void qc.invalidateQueries({ queryKey: ["pending"] });   // the card waits for you: the badge and the Office show it
        return toast("Ken asks you first: see Home.");
      }
      if (r.outcome !== "assigned") throw new Error(r.text || r.outcome);
      qc.setQueriesData<{ tasks: Pick<Commitment, "id" | "owner" | "owner_type">[] }>({ queryKey: ["tasks"] }, (old) => old && {
        ...old, tasks: old.tasks.map((x) => (x.id === t.id ? { ...x, owner: id, owner_type: id ? "agent" : null } : x)),
      });
      void qc.invalidateQueries({ queryKey: ["tasks", "agent"] });   // an agent's own list gains or loses the row
      toast(id ? `Given to ${id}: ${t.text}` : `It is yours now: ${t.text}`);
    }).catch((e: Error) => toast(`Could not assign it: ${e.message}`));
  };
  return (
    <Menu.Root>
      <Menu.Trigger className="asg" aria-label={`Owner: ${owner.name}. Assign to…`}>{owner.name}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu" side="bottom" align="start" sideOffset={4}>
          <Menu.Label className="menu-label">Assign to…</Menu.Label>
          <Menu.RadioGroup value={now} onValueChange={(v) => v !== now && give(v)}>
            <Menu.RadioItem className="menu-item" value="me"><Face actor={YOU} size={20} />You</Menu.RadioItem>
            {agents.map((a) => (
              <Menu.RadioItem key={a.id} className="menu-item" value={`principal:${a.id}`}>
                <Face actor={{ key: `agent:${a.id}`, kind: "agent", name: a.id }} size={20} />{a.id}
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
