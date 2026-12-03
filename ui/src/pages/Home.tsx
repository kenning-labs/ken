// Home: a facts headline, Since you left (the standout, full width), then Needs you beside the Due
// rail. On a phone, Needs you comes first. Each fact shows in one place: the lanes show what landed and
// what waits, Needs you is the one place that asks, the Due rail owns the week.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { type Card, type Commitment, api } from "../api";
import { DueRail } from "../home/DueRail";
import { buildLanes, cardLabel, type Session } from "../home/model";
import { NeedsYou } from "../home/NeedsYou";
import { Timeline } from "../home/Timeline";
import "../home/home.css";
import { Boundary, toast } from "../parts";
import { DAY, dayKey, hm, isoLocal, lastVisit, longDate, markSeen, shortDate } from "../time";

const omit = <T,>(o: Record<string, T>, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));

export function Home() {
  const qc = useQueryClient();
  const [since] = useState(() => lastVisit());
  const [loadedAt] = useState(() => Date.now());
  // what changed and what is due are a snapshot of this visit: a click never reflows them
  const changes = useQuery({
    queryKey: ["changes", since],
    // the next visit starts when this read was asked for: a change that lands after it is still news then
    queryFn: () => {
      const asked = Date.now();
      return api.changes(isoLocal(since)).then((r) => (markSeen(asked), r));
    },
    staleTime: Infinity, refetchOnWindowFocus: false,
  });
  const reads = useQuery({ queryKey: ["reads", since], queryFn: () => api.reads(isoLocal(since)), staleTime: Infinity, refetchOnWindowFocus: false });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const tasks = useQuery({ queryKey: ["tasks"], queryFn: () => api.tasks(), staleTime: Infinity, refetchOnWindowFocus: false });
  const [session, setSession] = useState<Session>({ answers: {}, ticks: {}, gone: {} });
  const [busy, setBusy] = useState(false);
  const [front, setFront] = useState("");
  const [skips, setSkips] = useState<Record<string, number>>({});
  const slot = useRef<HTMLDivElement>(null);
  const now = changes.dataUpdatedAt || loadedAt;

  // one card at a time: the one you picked, then the oldest; a skipped card goes to the end
  const done = (id: string) => !!session.answers[id] || !!session.gone[id];
  const queue = (cards.data ?? [])
    .filter((c) => !done(c.card_id))
    .sort((a, b) => Number(b.card_id === front) - Number(a.card_id === front) || (skips[a.card_id] ?? 0) - (skips[b.card_id] ?? 0));
  const answered = Object.values(session.answers).sort((a, b) => a.at - b.at);
  // every card of this visit, for the one cell: the open ones, then the ones that left it on this page
  const pend = cards.data ?? [];
  const visit = [...pend, ...[...answered.map((a) => a.card), ...Object.values(session.gone)].filter((c) => !pend.some((x) => x.card_id === c.card_id))];
  const open = tasks.data?.tasks ?? [];
  const toEnd = (id: string) => {
    setSkips((s) => ({ ...s, [id]: Math.max(0, ...Object.values(s)) + 1 }));
    setFront((f) => (f === id ? "" : f));
  };

  // an answer counts only when Ken took it (applied, rejected, queued). Otherwise the page says what
  // happened and reads the cards again; a card that failed goes behind the one you now read.
  const answer = (card: Card, yes: boolean) => {
    const id = card.card_id;
    setBusy(true);
    setSession((s) => ({ ...s, answers: { ...s.answers, [id]: { card, yes, at: Date.now() } } }));
    const undo = (gone: boolean) => setSession((s) => ({
      ...s, answers: omit(s.answers, id), gone: gone ? { ...s.gone, [id]: card } : s.gone,
    }));
    api.decide(id, yes).then(
      (r) => {
        if (r.outcome === "applied" || r.outcome === "rejected") toast(`${card.show.done[yes ? 0 : 1]}.`);
        else if (r.outcome === "queued") toast("Ken saves your answer when its engine runs.");
        else if (r.outcome === "act") {
          undo(false);
          toEnd(id);
          toast(`Ken could not do it, so "${cardLabel(card)}" stays open${r.text ? `: ${r.text}` : "."}`);
        } else {
          undo(true);
          toast(r.outcome === "no_such_card" ? `"${cardLabel(card)}" was already answered in another place.`
            : r.outcome === "restaled" ? `"${cardLabel(card)}" changed under the card. Ken asks again.`
            : r.outcome === "reasked" ? "Ken asks again, as a new record."
            : `Ken did not take the answer (${r.outcome}).`);
        }
      },
      (e: Error) => {
        undo(false);
        toEnd(id);
        toast(`Could not answer "${cardLabel(card)}": ${e.message}`);
      },
    ).finally(() => {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["pending"] });
    });
  };

  const tick = (t: Commitment) => {
    setSession((s) => ({ ...s, ticks: { ...s.ticks, [t.id]: Date.now() } }));
    api.completeTask(t.id).then((r) => {
      if (r.outcome === "completed") toast(`Marked done: ${t.text}`);
      else if (r.outcome === "queued") toast("Ken marks it done when its engine runs.");
      else if (r.outcome === "pending") toast("Ken asks you first: see Needs you.");
      else throw new Error(r.text || r.outcome);
    }).catch((e: Error) => {
      setSession((s) => ({ ...s, ticks: omit(s.ticks, t.id) }));
      toast(`Could not mark it done: ${e.message}`);
    }).finally(() => void qc.invalidateQueries({ queryKey: ["pending"] }));
  };

  // from the timeline: bring the card to the front of the slot, and show it
  const openCard = (card: Card) => {
    setFront(card.card_id);
    requestAnimationFrame(() => {
      const el = slot.current;
      if (!el) return;
      el.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      const nc = el.querySelector<HTMLElement>(`.nc[data-card="${card.card_id}"]`);
      nc?.focus({ preventScroll: true });
      nc?.classList.add("flash");
      setTimeout(() => nc?.classList.remove("flash"), 1400);
    });
  };

  const lanes = buildLanes({
    changes: changes.data?.changes ?? [], cards: cards.data ?? [], tasks: open, session, since, now,
  });
  const n = queue.length;
  const c = changes.data?.changes.length ?? 0;
  const at = dayKey(since) === dayKey(now) || now - since < DAY ? hm(since) : shortDate(since);

  return (
    <div className="home">
      <div className="hh">
        <p className="dt">{longDate(now)}</p>
        <h1>
          <span>{cards.isPending ? "Ken" : n ? `${n} ${n === 1 ? "needs" : "need"} you` : "All clear"}</span>
          <span className="sep"> · </span>
          <span>
            {changes.isPending ? `since ${at}` : `${c}${changes.data?.more ? "+" : ""} ${c === 1 ? "change" : "changes"} since ${at}`}
          </span>
        </h1>
      </div>
      <Boundary>
        <Timeline lanes={lanes} since={since} now={now} loading={changes.isPending} failed={changes.isError}
          retry={() => void changes.refetch()} onOpenCard={openCard} onTick={tick} reads={reads.data} />
      </Boundary>
      <div className="hgrid">
        <Boundary>
          <NeedsYou cards={visit} queue={queue} answered={answered} busy={busy} loading={cards.isPending}
            failed={cards.isError} retry={() => void cards.refetch()} now={now} slot={slot} onAnswer={answer}
            onSkip={toEnd} onFront={setFront} />
        </Boundary>
        <Boundary>
          <DueRail tasks={open} ticks={session.ticks} loading={tasks.isPending} failed={tasks.isError}
            retry={() => void tasks.refetch()} now={now} onTick={tick} />
        </Boundary>
      </div>
    </div>
  );
}
