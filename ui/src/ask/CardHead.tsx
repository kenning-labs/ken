// A card thread's pinned card: its label, the question, Now → Proposed and its answers. The answers call
// `decide`, the same path as Home, never the chat loop. An answer gives way to what you said in the same
// row, so nothing moves. On a phone the card is one 56 px line; a tap opens it in the peek.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { type Card, api } from "../api";
import { Context, held, typeIcon } from "../home/NeedsYou";
import { cardLabel } from "../home/model";
import { Icon, Peek, toast } from "../parts";
import { hm } from "../time";

interface Said {
  card: Card;
  yes: boolean;
  at: number;
}

/** The card the thread is about: from the open cards, or as you answered it here. */
export function useThreadCard(id: string) {
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const [said, setSaid] = useState<Said | null>(null);
  const card = said?.card ?? cards.data?.find((c) => c.card_id === id);
  const left = (cards.data ?? []).filter((c) => c.card_id !== id).length;
  return { card, said, setSaid, left, loading: cards.isPending };
}

export function CardHead({ t, now }: { t: ReturnType<typeof useThreadCard>; now: number }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<boolean | null>(null); // the answer that did not save
  const [gone, setGone] = useState(false);
  const [peek, setPeek] = useState(false);
  const { card, said } = t;
  if (t.loading) return null;

  const back = <Link className="lnk bkn" to="/">{t.left ? `Back to Needs you (${t.left})` : "Back to Home"}</Link>;
  if (!card || gone) {
    return (
      <div className="cthw">
        <section className="cth card" aria-label="The card this thread is about">
          <p className="cdone el"><Icon name="check" />This card is no longer open. It was answered or replaced.</p>
          <div className="cta">{back}</div>
        </section>
      </div>
    );
  }

  // an answer counts only when Ken took it (applied, rejected, queued), as on Home
  const answer = (yes: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    api.decide(card.card_id, yes).then(
      (r) => {
        if (r.outcome === "applied" || r.outcome === "rejected" || r.outcome === "queued") {
          t.setSaid({ card, yes, at: Date.now() });
          setPeek(false);
          if (r.outcome === "queued") toast("Ken saves your answer when its engine runs.");
        } else if (r.outcome === "act") {
          toast(`Ken could not do it, so "${cardLabel(card)}" stays open${r.text ? `: ${r.text}` : "."}`);
        } else {
          setGone(true);
          toast(r.outcome === "no_such_card" ? `"${cardLabel(card)}" was already answered in another place.`
            : r.outcome === "restaled" ? `"${cardLabel(card)}" changed under the card. Ken asks again.`
            : `Ken did not take the answer (${r.outcome}).`);
        }
      },
      () => setFailed(yes),
    ).finally(() => {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["pending"] });
    });
  };
  const now0 = held(card);
  const done = said && `${card.show.done[said.yes ? 0 : 1]} · ${hm(said.at)}`;
  const answers = (
    <>
      <button type="button" className="btn sm" disabled={busy} onClick={() => answer(true)}>{card.show.yes}</button>
      <button type="button" className="btn sm" disabled={busy} onClick={() => answer(false)}>{card.show.no}</button>
    </>
  );
  const nowProposed = (
    <p className="cnp">
      {now0 != null && <><span>Now</span><b>{now0}</b><Icon name="arrow" /></>}
      <span>Proposed</span><b className="pn">{card.question}</b>
    </p>
  );
  return (
    <div className="cthw">
      <section className="cth card" aria-labelledby="q-thread">
        <span className="tyl"><Icon name={typeIcon(card)} />{card.title}</span>
        <p className="q" id="q-thread">{card.show.question}</p>
        {nowProposed}
        <div className="cta">
          {done ? <><p className="cdone"><Icon name="check" />{done}</p>{back}</>
            : failed !== null ? (
              <>
                <p className="cerr"><Icon name="alert" />Not saved. Nothing changed.</p>
                <button type="button" className="btn sm" disabled={busy} onClick={() => answer(failed)}>Try again</button>
              </>
            ) : answers}
        </div>
      </section>
      <div className="cthm">
        <button type="button" className="cthb" aria-haspopup="dialog" onClick={() => setPeek(true)}>
          {done ? <><Icon name="check" /><b className="ok">{card.show.done[said!.yes ? 0 : 1]}</b></>
            : <><span className="tyl"><Icon name={typeIcon(card)} />{card.title}</span><b>{card.show.question}</b></>}
        </button>
        {done && back}
      </div>
      <Peek open={peek} onOpenChange={setPeek} kicker={card.title} title={card.show.question}
        footer={done ? <p className="cdone"><Icon name="check" />{done}</p>
          : failed !== null ? <><p className="cerr"><Icon name="alert" />Not saved. Nothing changed.</p><button type="button" className="btn sm" disabled={busy} onClick={() => answer(failed)}>Try again</button></>
          : answers}>
        <p className="eff">
          <span><b>Yes:</b> {(card.show.effect ?? card.show.done)[0]}.</span>
          <span><b>No:</b> {(card.show.effect ?? card.show.done)[1]}.</span>
        </p>
        <Context card={card} now={now} />
      </Peek>
    </div>
  );
}
