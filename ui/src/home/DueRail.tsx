// Due this week: beside Needs you. A week strip, then the chosen day: today shows what is overdue and due today,
// then up to 3 commitments from later this week. Every day sits in one cell, so a day pick or a Done tick never
// changes the page height. A tick keeps its row, struck through, until the page reloads. Red only for overdue.
// A row's text opens the commitment in the Peek (ledger/Entry.tsx), as on the Ledger; its owner's name opens Assign to….
import { useState } from "react";
import { Link } from "react-router";
import type { Commitment } from "../api";
import { KINDS } from "../ledger/data";
import { AssignMenu, EntryLink } from "../ledger/shared";
import { Face, Icon, State } from "../parts";
import { dateOnly, dayKey, dayLabel, hm, parseLocal, shortDate } from "../time";
import { ownerOf } from "./model";

interface Props {
  tasks: Commitment[];
  ticks: Record<string, number>;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  now: number;
  onTick: (t: Commitment) => void;
}

const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const LATER = 3; // commitments from later this week, under today

/** The seven days of this week, Monday first, as local midnights. */
function week(now: number): number[] {
  const d = new Date(now);
  const mon = d.getDate() - ((d.getDay() + 6) % 7);
  return DOW.map((_, i) => new Date(d.getFullYear(), d.getMonth(), mon + i).getTime());
}

export function DueRail(p: Props) {
  const days = week(p.now);
  const today = dayKey(p.now);
  const [sel, setSel] = useState(today);
  const done = (t: Commitment) => t.id in p.ticks;
  const dated = p.tasks.filter((t) => t.deadline);
  const on = (key: string) => dated.filter((t) => dayKey(parseLocal(t.deadline!)) === key);
  const open = p.tasks.filter((t) => !done(t)).length;
  const later = dated
    .filter((t) => dayKey(parseLocal(t.deadline!)) > today && parseLocal(t.deadline!) < days[6]! + 86_400_000)
    .sort((a, b) => parseLocal(a.deadline!) - parseLocal(b.deadline!))
    .slice(0, LATER);

  // when: overdue in red with its day; today the slot ("14:00") or the time it is due by; another day its date
  const when = (t: Commitment) => {
    if (done(t)) return <>done</>;
    const d = t.deadline ? parseLocal(t.deadline) : null;
    if (t.lane === "overdue" && d) return <em className="late">overdue, {dayLabel(d, p.now)}</em>;
    if (d && dayKey(d) !== today) return <>{dayLabel(d, p.now)}</>;
    const at = t.slot ? hm(parseLocal(t.slot.start)) : t.deadline && !dateOnly(t.deadline) ? `by ${hm(d!)}` : "";
    return <>today{at && ` ${at}`}</>;
  };
  const row = (t: Commitment) => {
    const owner = ownerOf(t);
    return (
      <li key={t.id} className={done(t) ? "du done" : "du"}>
        <button type="button" className="chk" role="checkbox" aria-checked={done(t)} aria-disabled={done(t)}
          aria-label={`Done: ${t.text}`} onClick={() => !done(t) && p.onTick(t)} />
        <span className="x">
          <EntryLink className="tx" k={KINDS[0]!} name={t.id}>{t.text}</EntryLink>
          <span className="m">
            {owner.kind !== "you" && <Face actor={owner} size={16} />}
            <span>{done(t) ? owner.name : <AssignMenu t={t} owner={owner} />} · {when(t)}</span>
          </span>
        </span>
      </li>
    );
  };
  const body = (day: number) => {
    const key = dayKey(day);
    const list = key === today ? p.tasks.filter((t) => t.lane === "overdue" || t.lane === "today") : on(key);
    const left = list.filter((t) => !done(t)).length;
    return (
      <>
        <h3 className="dayh">
          {key === today ? "Today and overdue" : <>{dayLabel(day, p.now)} <span>{left ? `${left} open` : list.length ? "all done" : ""}</span></>}
        </h3>
        {list.length ? <ul className="todo">{list.map(row)}</ul>
          : <p className="emp0">{key === today ? "Nothing is due today." : `Nothing is due on ${dayLabel(day, p.now)}.`}</p>}
        {key === today && later.length > 0 && (
          <>
            <h3 className="lh">Later this week</h3>
            <ul className="todo">{later.map(row)}</ul>
          </>
        )}
      </>
    );
  };

  return (
    <section className="due" aria-labelledby="h-due">
      <h2 id="h-due">Due this week</h2>
      <div className="week" role="group" aria-label="This week">
        {days.map((day, i) => {
          const key = dayKey(day);
          const n = on(key).length;
          return (
            <button key={key} type="button" className={key === today ? "dc td" : "dc"} aria-pressed={key === sel}
              aria-label={`${shortDate(day)}${key === today ? ", today" : ""}: ${n ? `${n} due` : "nothing due"}`}
              onClick={() => setSel(key)}>
              <small>{DOW[i]}</small>
              <b>{new Date(day).getDate()}</b>
              <i>{on(key).slice(0, 3).map((t) => <u key={t.id} className={done(t) ? "k" : ""} />)}</i>
            </button>
          );
        })}
      </div>
      <div className="dlst" role="region" aria-label={dayLabel(days.find((d) => dayKey(d) === sel) ?? p.now, p.now)}>
        {p.loading ? (
          <State>Loading commitments…</State>
        ) : p.failed ? (
          <State retry={p.retry}>Could not load commitments.</State>
        ) : (
          // every day in one cell: as tall as the busiest day
          <div className="stk">
            {days.map((day) => (
              <div key={day} className={dayKey(day) === sel ? "" : "off"} aria-hidden={dayKey(day) !== sel} inert={dayKey(day) !== sel}>
                {body(day)}
              </div>
            ))}
          </div>
        )}
      </div>
      <Link className="lnk all" to="/ledger">{open} open commitments<Icon name="go" /></Link>
    </section>
  );
}
