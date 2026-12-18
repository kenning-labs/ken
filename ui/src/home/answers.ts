// Your answers to Ken's cards and your Done ticks, for one visit: Home uses it, and so does the Office's panel. An
// answer shows as given at once and goes to the engine after the undo window; Undo takes it back in that time.
import { type QueryKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { type Card, type Commitment, api } from "../api";
import { toast } from "../parts";
import { cardLabel, type Session } from "./model";

const omit = <T,>(o: Record<string, T>, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));

/** How long an answer waits before it goes to the engine: Undo takes it back in that time. An object, so a test
 *  can set it. */
export const undoWindow = { ms: 5000 };
type Held = { card: Card; yes: boolean };

/** `also`: more queries to read again after an answer or a tick (the Office's room: the tokens and the tasks).
 *  `heard`: told of each answer as you give it (the Office plays it in the room). */
export function useAnswers(also: QueryKey[] = [], heard?: (card: Card, yes: boolean) => void) {
  const qc = useQueryClient();
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const [session, setSession] = useState<Session>({ answers: {}, ticks: {}, gone: {} });
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState<Held | null>(null);   // the last answer, not sent yet: Undo takes it back
  const hold = useRef<{ answer: Held; timer: number } | null>(null);
  const [front, setFront] = useState("");
  const [skips, setSkips] = useState<Record<string, number>>({});
  const slot = useRef<HTMLDivElement>(null);
  const reread = () => {
    void qc.invalidateQueries({ queryKey: ["pending"] });
    for (const k of also) void qc.invalidateQueries({ queryKey: k });
  };

  // one card at a time: the one you picked, then the oldest; a skipped card goes to the end
  const done = (id: string) => !!session.answers[id] || !!session.gone[id];
  const queue = (cards.data ?? [])
    .filter((c) => !done(c.card_id))
    .sort((a, b) => Number(b.card_id === front) - Number(a.card_id === front) || (skips[a.card_id] ?? 0) - (skips[b.card_id] ?? 0));
  const answered = Object.values(session.answers).sort((a, b) => a.at - b.at);
  // every card of this visit, for the one cell: the open ones, then the ones that left it on this page
  const pend = cards.data ?? [];
  const visit = [...pend, ...[...answered.map((a) => a.card), ...Object.values(session.gone)].filter((c) => !pend.some((x) => x.card_id === c.card_id))];
  const toEnd = (id: string) => {
    setSkips((s) => ({ ...s, [id]: Math.max(0, ...Object.values(s)) + 1 }));
    setFront((f) => (f === id ? "" : f));
  };

  // an answer goes to the engine after the undo window: on the next answer, when you leave the page, or when the
  // page closes, it goes at once.
  const answer = (card: Card, yes: boolean) => {
    flush();
    heard?.(card, yes);
    setSession((s) => ({ ...s, answers: { ...s.answers, [card.card_id]: { card, yes, at: Date.now() } } }));
    hold.current = { answer: { card, yes }, timer: window.setTimeout(flush, undoWindow.ms) };
    setHeld({ card, yes });
  };
  // send the held answer now. `closing`: the page closes, so the call must outlive it
  const flush = (closing = false) => {
    const h = hold.current;
    if (!h) return;
    clearTimeout(h.timer);
    hold.current = null;
    setHeld(null);
    send(h.answer.card, h.answer.yes, closing);
  };
  // Undo: the answer never leaves the page; the card comes back to the front
  const takeBack = () => {
    const h = hold.current;
    if (!h) return;
    clearTimeout(h.timer);
    hold.current = null;
    setHeld(null);
    const id = h.answer.card.card_id;
    setSession((s) => ({ ...s, answers: omit(s.answers, id) }));
    setFront(id);
  };
  const flushRef = useRef(flush);
  useEffect(() => { flushRef.current = flush; });
  useEffect(() => {
    const close = () => flushRef.current(true);
    addEventListener("pagehide", close);
    return () => {
      removeEventListener("pagehide", close);
      flushRef.current();   // you leave the page: the answer goes now
    };
  }, []);

  // an answer counts only when Ken took it (applied, rejected, queued). Otherwise the page says what
  // happened and reads the cards again; a card that failed goes behind the one you now read.
  const send = (card: Card, yes: boolean, closing: boolean) => {
    const id = card.card_id;
    setBusy(true);
    const undo = (gone: boolean) => setSession((s) => ({
      ...s, answers: omit(s.answers, id), gone: gone ? { ...s.gone, [id]: card } : s.gone,
    }));
    api.decide(id, yes, closing).then(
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
      reread();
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
    }).finally(reread);
  };

  /** What Needs you shows: every card, or only the ones `mine` keeps (an agent's own). */
  const needs = (mine: (c: Card) => boolean = () => true) => ({
    cards: visit.filter(mine), queue: queue.filter(mine), answered: answered.filter((a) => mine(a.card)), busy,
    loading: cards.isPending, failed: cards.isError, retry: () => void cards.refetch(), slot, onAnswer: answer, onSkip: toEnd,
    held: held && mine(held.card) ? (held.yes ? held.card.show.yes : held.card.show.no) : null, onUndo: takeBack,
  });
  return { cards, session, needs, tick, setFront, slot };
}
export type Answers = ReturnType<typeof useAnswers>;
