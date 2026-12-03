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
import { toast } from "../parts";
import { DAY, dayKey, hm, isoLocal, lastVisit, longDate, parseLocal, shortDate } from "../time";

const omit = <T,>(o: Record<string, T>, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));

export function Home() {
  const qc = useQueryClient();
  const [since] = useState(() => lastVisit());
  const [loadedAt] = useState(() => Date.now());
  // what changed and what is due are a snapshot of this visit: a click never reflows them
  const changes = useQuery({
    queryKey: ["changes", since], queryFn: () => api.changes(isoLocal(since)), staleTime: Infinity, refetchOnWindowFocus: false,
  });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const tasks = useQuery({ queryKey: ["tasks"], queryFn: () => api.tasks(), staleTime: Infinity, refetchOnWindowFocus: false });
  const [session, setSession] = useState<Session>({ answers: {}, ticks: {} });
  const [front, setFront] = useState("");
  const [skips, setSkips] = useState<Record<string, number>>({});
  const slot = useRef<HTMLDivElement>(null);
  const now = changes.dataUpdatedAt || loadedAt;

  // one card at a time: the one you picked, then the oldest; a skipped card goes to the end
  const queue = (cards.data ?? [])
    .filter((c) => !session.answers[c.card_id])
    .sort((a, b) => Number(b.card_id === front) - Number(a.card_id === front) || (skips[a.card_id] ?? 0) - (skips[b.card_id] ?? 0));
  const answered = Object.values(session.answers).sort((a, b) => a.at - b.at);
  const open = tasks.data?.tasks ?? [];
  const next = open
    .filter((t) => t.lane === "today" && t.slot && parseLocal(t.slot.start) > now && !(t.id in session.ticks))
    .sort((a, b) => parseLocal(a.slot!.start) - parseLocal(b.slot!.start))[0] ?? null;

  const answer = (card: Card, yes: boolean) => {
    setSession((s) => ({ ...s, answers: { ...s.answers, [card.card_id]: { card, yes, at: Date.now() } } }));
    qc.setQueryData<Card[]>(["pending"], (old) => old?.filter((c) => c.card_id !== card.card_id));
    api.decide(card.card_id, yes).then(
      (r) => toast(
        r.outcome === "no_such_card" ? "This card was already answered."
          : r.outcome === "queued" ? "Ken saves your answer when its engine runs."
          : r.outcome === "restaled" || r.outcome === "reasked" ? r.text ?? "Ken asks again."
          : `${card.show.done[yes ? 0 : 1]}.`,
      ),
      (e: Error) => {
        setSession((s) => ({ ...s, answers: omit(s.answers, card.card_id) }));
        toast(`Could not answer "${cardLabel(card)}": ${e.message}`);
      },
    ).finally(() => void qc.invalidateQueries({ queryKey: ["pending"] }));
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
      const nc = el.querySelector<HTMLElement>(".nc");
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
      <Timeline lanes={lanes} since={since} now={now} loading={changes.isPending} failed={changes.isError}
        retry={() => void changes.refetch()} onOpenCard={openCard} onTick={tick} />
      <div className="hgrid">
        <NeedsYou queue={queue} answered={answered} loading={cards.isPending} failed={cards.isError}
          retry={() => void cards.refetch()} next={next} now={now} slot={slot} onAnswer={answer}
          onSkip={(id) => {
            setSkips((s) => ({ ...s, [id]: Math.max(0, ...Object.values(s)) + 1 }));
            if (front === id) setFront("");
          }}
          onFront={setFront} />
        <DueRail tasks={open} ticks={session.ticks} loading={tasks.isPending} failed={tasks.isError}
          retry={() => void tasks.refetch()} now={now} onTick={tick} />
      </div>
    </div>
  );
}
