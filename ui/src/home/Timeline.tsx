// Since you left: one window, from your last visit to now, with a lane for each actor and one for you. A quiet
// record: a change in the ledger is a line of text, only a card that waits for you has a mark (a blue dot), one
// line for now. A gutter on each side holds what waited from before you left and what comes later today. A narrow
// window shows the same items as a list in time order. Under it, who read Ken. Nothing here changes height on a
// click: a lane packs its items once (up to 2 rows; yours 1), and a closer look opens in a popover over the page.
import * as Popover from "@radix-ui/react-popover";
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import type { Card, ReadsResult } from "../api";
import { Face, Icon, State } from "../parts";
import { dayKey, hm, shortDate, sinceLabel } from "../time";
import { type Axis, type Chip, GUT, type Item, LBL, type Lane, actorOf, axis, chips } from "./model";

interface Props {
  lanes: Lane[];
  since: number;
  now: number;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  onOpenCard: (card: Card) => void;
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
    <section className="since" aria-labelledby="h-since">
      <h2 id="h-since">Since you left</h2>
      <div ref={box}>
        {p.loading ? (
          <State>Loading what changed…</State>
        ) : p.failed ? (
          <State retry={p.retry}>Could not load what changed.</State>
        ) : ax ? (
          <Lanes {...p} ax={ax} trk={trk} />
        ) : empty ? (
          <State>Nothing changed since you left.</State>
        ) : (
          <List {...p} />
        )}
      </div>
      <Reads reads={p.reads} since={p.since} now={p.now} />
    </section>
  );
}

function Lanes(p: Props & { ax: Axis; trk: number }) {
  const { ax, trk } = p;
  return (
    <div className="tl">
      {p.lanes.map((lane) => {
        const cs = chips(lane.items, ax, trk, lane.key === "you" ? 1 : 2);
        return (
          <div className="lr" key={lane.key} data-lane={lane.key}>
            <span className="lnl"><Face actor={lane.actor} size={20} /><span>{lane.actor.name}</span></span>
            <div className="trk" style={{ "--rows": Math.max(1, ...cs.map((c) => c.row + 1)) } as CSSProperties}>
              {cs.length ? (
                cs.map((c) => <LaneChip key={c.items[0]!.key} chip={c} {...p} />)
              ) : (
                <span className="ynone" style={{ left: ax.ax0 }}>Nothing from you yet</span>
              )}
            </div>
          </div>
        );
      })}
      <span className="now" style={{ left: LBL + ax.xNow }} aria-hidden="true" />
      <div className="lr">
        <span />
        <div className="hours" aria-hidden="true">
          <span className="nowt" style={{ left: ax.xNow }}>now</span>
        </div>
      </div>
    </div>
  );
}

function when(it: Item, now: number) {
  return dayKey(it.m) === dayKey(now) ? hm(it.m) : `${shortDate(it.m)}, ${hm(it.m)}`;
}

function aria(items: Item[], now: number) {
  return items.map((it) => `${it.actor.name} ${it.verb} ${it.entry}, ${when(it, now)}. ${it.status}`).join(" ");
}

/** An item and its closer look: who, what, when, and the one thing you can do. */
function ItemPop(p: Props & { items: Item[]; className: string; style?: CSSProperties; children: ReactNode }) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className={p.className} style={p.style} aria-label={aria(p.items, p.now)}>{p.children}</button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="pop" side="bottom" align="start" sideOffset={6} collisionPadding={16} aria-label={p.items[0]!.label}>
          {p.items.map((it) => <PopItem key={it.key} it={it} {...p} />)}
          <Popover.Close className="cx" aria-label="Close"><Icon name="x" /></Popover.Close>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function LaneChip(p: Props & { chip: Chip; trk: number }) {
  const { chip: c } = p;
  const pos = c.right ? { right: Math.max(0, p.trk - c.at - 15) } : { left: Math.max(0, c.at - 15) };
  const more = c.items.length - 1;
  return (
    <ItemPop {...p} items={c.items} className={`tc ${c.st}${c.right ? " ra" : ""}`}
      style={{ ...pos, "--i": c.row, maxWidth: c.gut ? GUT : undefined } as unknown as CSSProperties}>
      <span>{c.items[0]!.label}</span>
      {more > 0 && <span className="mo">+{more}</span>}
    </ItemPop>
  );
}

function PopItem({ it, now, onOpenCard }: Props & { it: Item }) {
  return (
    <div className="pe">
      <p className="pt">
        <Face actor={it.actor} size={20} />
        <span><b>{it.actor.name}</b> {it.verb}</span>
        <time>{when(it, now)}</time>
      </p>
      <p className="po">{it.entry}</p>
      {it.card ? (
        <p className="pa">
          <span>Waits for you.</span>
          <Popover.Close asChild>
            <button type="button" className="btn" onClick={() => onOpenCard(it.card!)}>Open the card</button>
          </Popover.Close>
        </p>
      ) : (
        <p className="ps">{it.status}</p>
      )}
    </div>
  );
}

// the list form: every item in time order, as the lanes show it: its time, its face, its name
function List(p: Props) {
  const all = p.lanes.flatMap((l) => l.items).sort((a, b) => a.m - b.m);
  return (
    <ol className="vl" aria-label="Since you left">
      {all.map((it) => (
        <li key={it.key}>
          <ItemPop {...p} items={[it]} className={`vr ${it.st}`}>
            <time>{hm(it.m)}{dayKey(it.m) !== dayKey(p.now) && <small>{shortDate(it.m)}</small>}</time>
            <Face actor={it.actor} size={24} />
            <span className="tc"><span>{it.label}</span></span>
          </ItemPop>
        </li>
      ))}
    </ol>
  );
}

// who read Ken since you left: one quiet line, then each caller with its reads and the entry it asked for most
function Reads({ reads, since, now }: { reads?: ReadsResult; since: number; now: number }) {
  const total = reads?.agents.reduce((n, a) => n + a.reads, 0) ?? 0;
  return (
    <p className="reads">
      {!reads ? <span>Reads since {sinceLabel(since, now)}</span>
        : total ? <span>Agents read Ken <b>{total} {total === 1 ? "time" : "times"}</b> since {sinceLabel(since, now)}</span>
        : <span>No agent read Ken since {sinceLabel(since, now)}</span>}
      {reads?.agents.map((a) => (
        <span key={a.who} className="rdi">
          <Face actor={actorOf(a.who, "agent")} size={16} />
          <b>{a.who}</b> {a.reads} {a.reads === 1 ? "read" : "reads"}
          {a.top && <> · {a.top.entry} ×{a.top.count}</>}
        </span>
      ))}
    </p>
  );
}
