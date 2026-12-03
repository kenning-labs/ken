// What the peek shows: one entry (a commitment from get_context; a person, project or asset from who_is;
// a rule or a fact from find), a whole list, or a long answer. A name inside opens in the same panel.
import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { api, callTool } from "../api";
import { State } from "../parts";
import type { Ref } from "./client";
import { PeekCtx, Pk, type View, isTask, kindOf } from "./elements";
import { dayLabel, hm, parseLocal } from "../time";

interface Found {
  beliefs: { kind: string; name: string; note: string; updated: string | null }[];
  tasks: { id: string; text: string; deadline: string | null; owner: string | null; status?: string }[];
}

const at = (s: string | null | undefined, now: number) => {
  if (!s) return "";
  const m = parseLocal(s);
  return `${dayLabel(m, now)}, ${hm(m)}`;
};

export const peekHead = (v: View): [string, string] =>
  v.k === "ref" ? [kindOf(v.ref.kind)[0], v.ref.name] : [v.kicker, v.title];

export function PeekBody({ view }: { view: View }) {
  if (view.k === "ref") return <RefPeek r={view.ref} />;
  if (view.k === "text") return <>{view.paras.map((p, i) => <p key={i} className="note">{p}</p>)}</>;
  return (
    <ul className="pkl">
      {view.rows.map((row, i) => (
        <li key={i}>
          <span className="x">
            <Pk r={row.ref} />
            {row.sub && <small className={row.late ? "late" : undefined}>{row.sub}</small>}
          </span>
        </li>
      ))}
    </ul>
  );
}

function RefPeek({ r }: { r: Ref }) {
  const { now } = useContext(PeekCtx);
  const task = isTask(r) && !!r.id;
  const ctx = useQuery({ queryKey: ["context", r.id], queryFn: () => api.context(r.id!), enabled: task });
  const who = useQuery({ queryKey: ["who", r.name], queryFn: () => api.whoIs(r.name), enabled: !task && !isTask(r) });
  // a rule, a fact, or a commitment with no id: a word search, then the entry of that name
  const look = !task && (isTask(r) || who.data?.known === false);
  const found = useQuery({ queryKey: ["find", r.name], queryFn: () => callTool<Found>("find", { query: r.name }), enabled: look });

  if (task) {
    if (ctx.isPending) return <State>Loading…</State>;
    if (ctx.isError || ctx.data.error || !ctx.data.task) return <State retry={() => void ctx.refetch()}>This entry did not load.</State>;
    const t = ctx.data.task;
    return (
      <>
        <p className="note">{t.text}</p>
        <dl className="pkf">
          <div><dt>Deadline</dt><dd>{t.deadline ? at(t.deadline, now) : "None"}</dd></div>
          <div><dt>Owner</dt><dd>{t.owner ?? "You"}</dd></div>
          <div><dt>Status</dt><dd>{t.status}</dd></div>
        </dl>
        {ctx.data.related && ctx.data.related.length > 0 && (
          <>
            <h3>Related</h3>
            <ul className="pkl">
              {ctx.data.related.map((x) => (
                <li key={`${x.kind}:${x.name}`}>
                  <span className="x"><Pk r={{ kind: x.kind, name: x.name }} /><small>{kindOf(x.kind)[0]} · {x.why}</small></span>
                </li>
              ))}
            </ul>
          </>
        )}
        {ctx.data.last_report && (
          <>
            <h3>Last report</h3>
            <p className="note">{ctx.data.last_report.what} <span className="dim">· {at(ctx.data.last_report.when, now)}</span></p>
          </>
        )}
      </>
    );
  }
  if (!look) {
    if (who.isPending) return <State>Loading…</State>;
    if (who.isError) return <State retry={() => void who.refetch()}>This entry did not load.</State>;
    const w = who.data;
    return (
      <>
        {w.note && <p className="note">{w.note}</p>}
        {w.links && w.links.length > 0 && (
          <>
            <h3>Links</h3>
            <ul className="pkl">{w.links.map((l) => <li key={l.text}><span className="x">{l.text}</span></li>)}</ul>
          </>
        )}
        {w.history && w.history.length > 0 && (
          <>
            <h3>History</h3>
            <ul className="pkl">
              {w.history.slice(0, 5).map((h, i) => (
                <li key={i}>
                  <span className="x">
                    <span>{h.what === "created" ? "Added" : "Changed"}{h.who ? ` by ${h.who === "owner" ? "you" : h.who}` : ""}</span>
                    {h.detail && <small>{h.detail}</small>}
                  </span>
                  {h.when && <time>{at(h.when, now)}</time>}
                </li>
              ))}
            </ul>
          </>
        )}
      </>
    );
  }
  if (found.isPending) return <State>Loading…</State>;
  if (found.isError) return <State retry={() => void found.refetch()}>This entry did not load.</State>;
  const key = r.name.trim().toLowerCase();
  const b = found.data.beliefs.find((x) => x.name.toLowerCase() === key);
  const t = found.data.tasks.find((x) => x.text.toLowerCase() === key);
  if (b) {
    return (
      <>
        <p className="note">{b.note}</p>
        {b.updated && <dl className="pkf"><div><dt>Updated</dt><dd>{at(b.updated, now)}</dd></div></dl>}
      </>
    );
  }
  if (t) {
    return (
      <dl className="pkf">
        <div><dt>Deadline</dt><dd>{t.deadline ? at(t.deadline, now) : "None"}</dd></div>
        <div><dt>Owner</dt><dd>{t.owner ?? "You"}</dd></div>
        {t.status && <div><dt>Status</dt><dd>{t.status}</dd></div>}
      </dl>
    );
  }
  return <p className="note dim">Ken holds nothing more on {r.name}.</p>;
}
