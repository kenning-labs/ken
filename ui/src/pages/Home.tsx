// Home (v12): Since you left (full width), then Needs you beside Due this week. On a phone, Needs you comes
// first. Each fact shows in one place: the lanes show what landed and what waits, Needs you is the one place
// that asks, Due owns the week. The one count of what waits is the badge in the sidebar.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { type Card, api } from "../api";
import { useAnswers } from "../home/answers";
import { DueRail } from "../home/DueRail";
import { buildLanes } from "../home/model";
import { NeedsYou } from "../home/NeedsYou";
import { EntryPeek } from "../ledger/Entry";
import { Timeline } from "../home/Timeline";
import "../home/home.css";
import { Boundary } from "../parts";
import { isoLocal, lastVisit, markSeen } from "../time";

export { undoWindow } from "../home/answers";

export function Home() {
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
  const tasks = useQuery({ queryKey: ["tasks"], queryFn: () => api.tasks(), staleTime: Infinity, refetchOnWindowFocus: false });
  const ans = useAnswers();
  const { cards, session, slot } = ans;
  const now = changes.dataUpdatedAt || loadedAt;
  const open = tasks.data?.tasks ?? [];

  // from the timeline: bring the card to the front of the slot, and show it
  const openCard = (card: Card) => {
    ans.setFront(card.card_id);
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

  return (
    <EntryPeek>
    <div className="home">
      <h1 className="sr-only">Home</h1>
      <Boundary>
        <Timeline lanes={lanes} since={since} now={now} loading={changes.isPending} failed={changes.isError}
          retry={() => void changes.refetch()} onOpenCard={openCard} reads={reads.data} />
      </Boundary>
      <div className="hgrid">
        <Boundary>
          <NeedsYou {...ans.needs()} now={now} />
        </Boundary>
        <Boundary>
          <DueRail tasks={open} ticks={session.ticks} loading={tasks.isPending} failed={tasks.isError}
            retry={() => void tasks.refetch()} now={now} onTick={ans.tick} />
        </Boundary>
      </div>
    </div>
    </EntryPeek>
  );
}
