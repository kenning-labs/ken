// Since you left: one window, from your last visit to now, with a lane for each actor and one for you.
// A gutter on each side holds what waited from before you left and what comes later today. A narrow
// window shows the same items as a list. Under it, who read Ken. Nothing here changes height on a click:
// a lane packs its chips once (up to 2 rows; yours 1), and a closer look opens in a popover over the page.
import * as Popover from "@radix-ui/react-popover";
import { useLayoutEffect, useRef, useState } from "react";
import type { Card, Commitment, ReadsResult } from "../api";
import { Face, Icon, State } from "../parts";
import { dayKey, dur, hm, shortDate, sinceLabel } from "../time";
import { type Axis, type Chip, GUT, type Item, LBL, type Lane, QUIET, actorOf, axis, chips } from "./model";

interface Props {
  lanes: Lane[];
  since: number;
  now: number;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  onOpenCard: (card: Card) => void;
  onTick: (task: Commitment) => void;
  reads?: ReadsResult;
}

export function Timeline(p: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return; // a test DOM: the list form
    const ro = new ResizeObserver(([e]) => setW(Math.round(e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const trk = w - LBL;
  const ax = w ? axis(p.lanes.flatMap((l) => l.items.map((i) => i.m)), p.since, p.now, trk) : null;
  const empty = p.lanes.every((l) => !l.items.length);

  return (
    <section className="hero card" aria-labelledby="h-hero">
      <div className="hd">
        <h2 id="h-hero">Since you left</h2>
        <span className="dim">{sinceLabel(p.since, p.now)} → now {hm(p.now)}</span>
        {ax && (
          <span className="lg" aria-hidden="true">
            <span><i />In the ledger</span>
            <span><i className="p" />Waits for you</span>
            <span><span className="dmk"><Icon name="commitment" /></span>Due</span>
            <span><i className="q" />Quiet, folded</span>
          </span>
        )}
      </div>
      <div ref={box}>
        {p.loading ? (
          <State>Loading what changed…</State>
        ) : p.failed ? (
          <State retry={p.retry}>Could not load what changed.</State>
        ) : (
          <>
            {empty && <State>Nothing changed since you left.</State>}
            {ax ? <Lanes {...p} ax={ax} trk={trk} /> : <List {...p} />}
          </>
        )}
      </div>
      <Reads reads={p.reads} since={p.since} now={p.now} />
    </section>
  );
}

function LaneHead({ lane }: { lane: Lane }) {
  return lane.actor ? (
    <span className="lnl"><Face actor={lane.actor} /><span>{lane.actor.name}</span></span>
  ) : (
    <span className="lnl"><span className="dmk"><Icon name="commitment" /></span><span>Due</span></span>
  );
}

function Lanes(p: Props & { ax: Axis; trk: number }) {
  const { ax, trk } = p;
  return (
    <div className="tl">
      <div className="ov" aria-hidden="true">
        {ax.bands.map((b) => <span key={b.x} className="qb" style={{ left: b.x, width: b.w }} />)}
        <span className="gsep" style={{ left: ax.ax0 - 6 }} />
        <span className="fut" style={{ left: ax.xNow + 6 }} />
        <span className="now" style={{ left: ax.xNow }} />
      </div>
      {p.lanes.map((lane) => {
        const cs = chips(lane.items, ax, trk, lane.key === "you" ? 1 : 2);
        return (
          <div className="lr" key={lane.key} data-lane={lane.key}>
            <LaneHead lane={lane} />
            <div className="trk" style={{ height: 44 * Math.max(1, ...cs.map((c) => c.row + 1)) }}>
              {cs.length ? (
                cs.map((c) => <ChipPop key={c.items[0]!.key} chip={c} {...p} />)
              ) : (
                <span className="ynone" style={{ left: ax.ax0 + 8 }}>Nothing from you yet</span>
              )}
            </div>
          </div>
        );
      })}
      <div className="lr">
        <span />
        <div className="hours" aria-hidden="true">
          <span className="g0" style={{ left: 0 }}>Before you left</span>
          {hourLabels(ax, p.now).map((l) => (
            <span key={l.x} className={l.first ? "l" : ""} style={{ left: l.x }} title={l.title}>{l.text}</span>
          ))}
          <span className="nowt" style={{ left: ax.xNow }}>now {hm(p.now)}</span>
          <span className="g0" style={{ left: trk - GUT }}>Later today</span>
        </div>
      </div>
    </div>
  );
}

/** The axis labels: where each busy stretch starts and how long each fold is. A label that would touch
 *  the one before it, or the now label, is left out. */
function hourLabels(ax: Axis, now: number) {
  const all = [
    ...ax.starts.filter((s) => s.m !== now).map((s) => ({ x: s.x, text: hm(s.m), first: s.first, title: undefined })),
    ...ax.bands.map((b) => ({ x: b.x + b.w / 2, text: dur(b.ms), first: false, title: `Quiet ${dur(b.ms)}: nothing happened` })),
  ].sort((a, b) => a.x - b.x);
  const kept: typeof all = [];
  let edge = -Infinity;
  for (const l of all) {
    const w = l.text.length * 7;
    const left = l.first ? l.x : l.x - w / 2;
    if (left < edge + 6 || left + w > ax.xNow - 80) continue;   // "now HH:MM" ends at the now line
    kept.push(l);
    edge = left + w;
  }
  return kept;
}

function when(it: Item, now: number) {
  return dayKey(it.m) === dayKey(now) ? hm(it.m) : `${shortDate(it.m)}, ${hm(it.m)}`;
}

function aria(c: Chip, now: number) {
  return c.items.map((it) => `${it.actor.name} ${it.verb} ${it.entry}, ${when(it, now)}. ${it.status}`).join(" ");
}

function ChipPop(p: Props & { chip: Chip; trk: number }) {
  const { chip: c } = p;
  const pos = c.right ? { right: Math.max(0, p.trk - c.at - 15) } : { left: Math.max(0, c.at - 15) };
  const first = c.items[0]!;
  const more = c.items.length - 1;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className={`tc ${c.st}${c.right ? " ra" : ""}`}
          style={{ ...pos, top: 7 + c.row * 44, maxWidth: c.gut ? GUT : undefined }} aria-label={aria(c, p.now)}>
          <Face actor={first.actor} />
          <span>{first.label}</span>
          {more > 0 && <span className="mo">+{more}</span>}
          {c.st === "in" ? <Icon name="check" /> : c.st === "late" ? <Icon name="alert" /> : null}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="pop" side="bottom" align="start" sideOffset={6} collisionPadding={16} aria-label={first.label}>
          {c.items.map((it) => <PopItem key={it.key} it={it} {...p} />)}
          <Popover.Close className="cx" aria-label="Close"><Icon name="x" /></Popover.Close>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function PopItem({ it, now, onOpenCard, onTick }: Props & { it: Item }) {
  return (
    <div className="pe">
      <p className="pt">
        <Face actor={it.actor} />
        <b>{it.actor.name}</b>
        <span>{it.verb}</span>
        <time>{when(it, now)}</time>
      </p>
      <span className={`chip${it.st === "wait" ? " new" : ""}`}><Icon name={it.icon} /><span>{it.entry}</span></span>
      {it.card ? (
        <p className="ps w">
          Waits for you.{" "}
          <Popover.Close asChild>
            <button type="button" className="lnk in" onClick={() => onOpenCard(it.card!)}>Open the card</button>
          </Popover.Close>
        </p>
      ) : (
        <p className="ps">{it.status}</p>
      )}
      {it.task && (
        <Popover.Close asChild>
          <button type="button" className="btn sm" onClick={() => onTick(it.task!)}>
            <Icon name="check" />Mark done
          </button>
        </Popover.Close>
      )}
    </div>
  );
}

// the list form: time, face, who and verb, the entry, its state. "Before you left" first, quiet gaps
// between, your one row, the now line, then later today.
function List({ lanes, since, now, onOpenCard }: Props) {
  const all = lanes.flatMap((l) => l.items).sort((a, b) => a.m - b.m);
  const mine = (it: Item) => it.lane === "you";
  const before = all.filter((it) => it.zone === "before");
  const during = all.filter((it) => it.zone === "axis" && !mine(it));
  const later = all.filter((it) => it.zone === "later");
  const you = all.filter(mine);
  const last = you[you.length - 1];

  const time = (it: Item) =>
    dayKey(it.m) === dayKey(now) ? <time>{hm(it.m)}</time> : <time>{hm(it.m)}<small>{shortDate(it.m)}</small></time>;
  const row = (it: Item) => (
    <li key={it.key}>
      {time(it)}
      <Face actor={it.actor} />
      <span className="x">
        <b>{it.actor.name}</b>
        <span className={it.st === "late" ? "late" : ""}>{it.verb}</span>
        <span className={`chip${it.st === "wait" ? " new" : ""}`}><Icon name={it.icon} /><span>{it.entry}</span></span>
      </span>
      {it.card ? (
        <button type="button" className="lnk st w" onClick={() => onOpenCard(it.card!)}>Waits for you</button>
      ) : (
        <span className="st">{it.st === "in" && <Icon name="check" />}{it.status}</span>
      )}
    </li>
  );

  const rows = [];
  if (before.length) rows.push(<li key="hb" className="vh2">Before you left</li>, ...before.map(row));
  rows.push(<li key="left" className="left">You left · {hm(since)}</li>);
  let prev = since;
  for (const it of during) {
    if (it.m - prev > QUIET) rows.push(<li key={`q${it.key}`} className="qrow">Quiet {dur(it.m - prev)}</li>);
    rows.push(row(it));
    prev = it.m;
  }
  if (now - prev > QUIET) rows.push(<li key="qnow" className="qrow">Quiet {dur(now - prev)}</li>);
  // your changes share one row, the same height empty or full, so a click never pushes the page
  rows.push(
    <li key="you" className="you" data-lane="you">
      <time />{/* your latest, out of time order: this row stays in place */}
      <Face actor={{ key: "you", kind: "you", name: "You" }} />
      <span className="x">
        <b>You</b>
        {last ? <span>{last.verb}</span> : <span />}
        {last ? (
          <span className="chip"><Icon name={last.icon} /><span>{last.entry}</span></span>
        ) : (
          <span className="ynone">Nothing from you yet</span>
        )}
      </span>
      <span className="st">
        {last && <Icon name="check" />}
        {last ? `By you, ${hm(last.m)}${you.length > 1 ? ` · +${you.length - 1} more` : ""}` : ""}
      </span>
    </li>,
  );
  rows.push(<li key="now" className="nowl" aria-label={`Now, ${hm(now)}`}>now {hm(now)}</li>);
  if (later.length) rows.push(<li key="hl" className="vh2">Later today</li>, ...later.map(row));
  return <ol className="vl" aria-label="Since you left">{rows}</ol>;
}

// who read Ken since you left: the total, then each caller with its reads and the entry it asked for most
function Reads({ reads, since, now }: { reads?: ReadsResult; since: number; now: number }) {
  const total = reads?.agents.reduce((n, a) => n + a.reads, 0) ?? 0;
  return (
    <div className="reads">
      <p className="proof">
        <Icon name="rule" />
        {!reads ? <span>Reads since {sinceLabel(since, now)}</span>
          : total ? <span>Agents read Ken <b>{total} {total === 1 ? "time" : "times"}</b> since {sinceLabel(since, now)}</span>
          : <span>No agent read Ken since {sinceLabel(since, now)}</span>}
      </p>
      {reads && reads.agents.length > 0 && (
        <ul aria-label="Agents since you left">
          {reads.agents.map((a) => (
            <li key={a.who} className="rdi">
              <Face actor={actorOf(a.who, "agent")} size={32} />
              <span className="x">
                <b>{a.who}</b>
                <small>
                  {a.reads} {a.reads === 1 ? "read" : "reads"}
                  {a.top && <> · <b>{a.top.entry}</b> ×{a.top.count}</>}
                </small>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
