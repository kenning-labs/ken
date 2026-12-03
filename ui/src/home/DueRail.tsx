// Due: the small rail beside Needs you. A week strip, then the chosen day in a box of fixed height: a
// busy day scrolls inside it, so a day pick or a Done tick never changes the page height. A tick keeps
// its row, struck through, until the page reloads.
import { useState } from "react";
import { Link } from "react-router";
import type { Commitment } from "../api";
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
  const late = (t: Commitment) => t.lane === "overdue" && !done(t);
  const dated = p.tasks.filter((t) => t.deadline);
  const on = (key: string) => dated.filter((t) => dayKey(parseLocal(t.deadline!)) === key);
  const open = p.tasks.filter((t) => !done(t)).length;
  const after = dated
    .filter((t) => !done(t) && parseLocal(t.deadline!) >= days[6]! + 86_400_000)
    .sort((a, b) => parseLocal(a.deadline!) - parseLocal(b.deadline!))[0];

  // today: the slot ("14:00") and the time it is due by ("by 17:00"); a date alone has no time
  const when = (t: Commitment) => {
    const by = t.deadline && !dateOnly(t.deadline) && dayKey(parseLocal(t.deadline)) === dayKey(p.now)
      ? `by ${hm(parseLocal(t.deadline))}` : "";
    return [t.slot && hm(parseLocal(t.slot.start)), by].filter(Boolean).join(" · ");
  };
  const row = (t: Commitment, showDate: boolean) => {
    const owner = ownerOf(t);
    return (
      <li key={t.id} className={`du${done(t) ? " done" : ""}`}>
        <button type="button" className="chk" role="checkbox" aria-checked={done(t)} aria-disabled={done(t)}
          aria-label={`Done: ${t.text}`} onClick={() => !done(t) && p.onTick(t)} />
        <span className="x">
          <span className="tx">{t.text}</span>
          <span className="m">
            <Face actor={owner} size={20} />
            <span>{owner.name}</span>
            {showDate && t.deadline ? (
              <> · <span className={late(t) ? "late" : ""}>{dayLabel(parseLocal(t.deadline), p.now)}</span></>
            ) : !done(t) && when(t) ? (
              <> · <span>{when(t)}</span></>
            ) : null}
          </span>
        </span>
      </li>
    );
  };
  const group = (label: string, list: Commitment[], red = false) =>
    list.length ? (
      <div key={label}>
        <h3 className={red ? "late" : ""}>
          {red && <Icon name="alert" />}
          {label} <span className="n">{list.filter((t) => !done(t)).length}</span>
        </h3>
        <ul>{list.map((t) => row(t, red))}</ul>
      </div>
    ) : null;
  const body = (day: number) => {
    const key = dayKey(day);
    const parts =
      key === today
        ? [group("Overdue", p.tasks.filter((t) => t.lane === "overdue"), true), group("Today", p.tasks.filter((t) => t.lane === "today"))]
        : [group(dayLabel(day, p.now), on(key), key < today)];
    return parts.some(Boolean) ? parts
      : <p className="dim emp0">{key === today ? "Nothing is due today." : `Nothing is due on ${dayLabel(day, p.now)}.`}</p>;
  };

  return (
    <aside className="due card" aria-labelledby="h-due">
      <div className="hd">
        <h2 id="h-due">Due</h2>
        <span className="dim">{shortDate(days[0]!)} – {shortDate(days[6]!)}</span>
      </div>
      <div className="wk7" role="group" aria-label="This week">
        {days.map((day, i) => {
          const key = dayKey(day);
          const n = on(key).length;
          return (
            <button key={key} type="button" className={`dc${key === today ? " td" : ""}`} aria-pressed={key === sel}
              aria-label={`${shortDate(day)}${key === today ? ", today" : ""}: ${n ? `${n} due` : "nothing due"}`}
              onClick={() => setSel(key)}>
              <span>{DOW[i]}</span>
              <span className="dn">{new Date(day).getDate()}</span>
              <span className="dd">
                {on(key).slice(0, 3).map((t) => <i key={t.id} className={done(t) ? "k" : late(t) ? "lt" : ""} />)}
              </span>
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
          // every day in one cell: the box is as tall as the busiest day on a phone, fixed on a desktop
          <div className="stk dstk">
            {days.map((day) => (
              <div key={day} className={dayKey(day) === sel ? "" : "off"} aria-hidden={dayKey(day) !== sel} inert={dayKey(day) !== sel}>
                {body(day)}
              </div>
            ))}
          </div>
        )}
      </div>
      <p className="nx">
        {after ? (
          <>Later: <span className="tx">{after.text}</span> · {dayLabel(parseLocal(after.deadline!), p.now)}</>
        ) : (
          "Nothing is due after this week."
        )}
      </p>
      <Link className="lnk all" to="/ledger">{open} open commitments<Icon name="go" /></Link>
    </aside>
  );
}
