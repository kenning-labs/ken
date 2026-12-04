// A card thread's pinned card: one line, its question and its answers. A tap on the question opens the whole
// card (what each answer does, Now → Proposed, who asked, the evidence) over the thread, so nothing moves; a
// second tap closes it. The answers call `decide`, the same path as Home, never the chat loop. An answer
// gives way to what you said in the same row. A card you answered (here, on Home, or before a reload) keeps
// its place and says what you said; its thread is read-only then (the engine refuses a turn: 409).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { type Card, api, callTool } from "../api";
import { Context, typeIcon } from "../home/NeedsYou";
import { cardLabel } from "../home/model";
import { Icon, toast } from "../parts";
import { DAY, hm, isoLocal, parseLocal, startOfDay } from "../time";
import { Glyph } from "./elements";

interface Said {
  yes: boolean | null; // null: an answer that is neither (not the same, failed)
  word: string;
  at: number;
  about?: string; // the card's record, from the log of answers ("projects.ken_cloud")
}

// the cards this tab showed: an answered card keeps its words after it leaves the open cards
const shown = new Map<string, Card>();

/** Your answer to a card that is no longer open, from the engine's log of answers (the last 30 days). */
async function answerOf(id: string): Promise<Said | null> {
  const since = isoLocal(startOfDay(Date.now() - 30 * DAY)).slice(0, 10);
  const out = await callTool<{ answers?: { card_id: string; answer: string; when: string; about?: string }[] }>("events", { since, answers: true });
  const a = out.answers?.find((x) => x.card_id === id);
  return a ? { yes: a.answer === "yes" ? true : a.answer === "no" ? false : null, word: a.answer, at: parseLocal(a.when), about: a.about } : null;
}

/** The card the thread is about: open, answered here, or answered before. */
export function useThreadCard(id: string) {
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending, enabled: !!id });
  const [saidOn, setSaidOn] = useState<{ id: string; said: Said } | null>(null);
  const here = saidOn?.id === id ? saidOn.said : null;   // an answer here belongs to its own card (Chats switches)
  const setSaid = (said: Said) => setSaidOn({ id, said });
  const open = cards.data?.find((c) => c.card_id === id);
  useEffect(() => {
    if (open) shown.set(open.card_id, open);
  }, [open]);
  const closed = !!id && !!cards.data && !open && !here;
  const before = useQuery({ queryKey: ["answer", id], queryFn: () => answerOf(id), enabled: closed });
  const said = here ?? (closed ? before.data ?? null : null);
  const left = (cards.data ?? []).filter((c) => c.card_id !== id).length;
  return {
    card: open ?? shown.get(id), open: !!open, said, setSaid, left,
    ended: !!id && (!!here || (!!cards.data && !open)),   // answered or replaced: the thread is read-only
    loading: cards.isPending, checking: closed && before.isPending,   // checking: the card keeps its place
  };
}

export function CardHead({ t, now }: { t: ReturnType<typeof useThreadCard>; now: number }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<boolean | null>(null); // the answer that did not save
  const [more, setMore] = useState(false); // the whole card, over the thread
  const { card, said } = t;
  if (t.loading || (t.checking && !card)) return null;

  const back = <Link className="lnk bkn" to="/">{t.left ? `Back to Needs you (${t.left})` : "Back to Home"}</Link>;
  const saidText = (c: Card | undefined, s: Said) =>
    `${c && s.yes !== null ? c.show.done[s.yes ? 0 : 1] : s.yes === null ? `You answered: ${s.word.replace(/_/g, " ")}` : `You said ${s.yes ? "yes" : "no"}`} · ${hm(s.at)}`;
  if (!card || (!t.open && !said && !t.checking)) {
    // closed, and nothing in this tab or the log says how: Ken replaced it (or it is older than 30 days)
    return (
      <div className="cthw">
        <section className="cth card" aria-label="The card this thread is about">
          {said?.about && <span className="tyl">{said.about.slice(said.about.indexOf(":") + 1).split(".").pop()!.replace(/_/g, " ")}</span>}
          {said ? <p className="cdone"><Icon name="check" />{saidText(undefined, said)}</p>
            : <p className="cdone el"><Icon name="check" />This card is no longer open. Ken replaced it, or you answered it.</p>}
          <div className="cta">{back}</div>
        </section>
      </div>
    );
  }

  // an answer counts only when Ken took it (applied, rejected, queued), as on Home. Any other outcome
  // reads the open cards again: the card stays while it is open.
  const answer = (yes: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    api.decide(card.card_id, yes).then(
      (r) => {
        if (r.outcome === "applied" || r.outcome === "rejected" || r.outcome === "queued") {
          t.setSaid({ yes, word: yes ? "yes" : "no", at: Date.now() });
          setMore(false);
          if (r.outcome === "queued") toast("Ken saves your answer when its engine runs.");
        } else {
          toast(r.outcome === "act" ? `Ken could not do it, so "${cardLabel(card)}" stays open${r.text ? `: ${r.text}` : "."}`
            : r.outcome === "no_such_card" ? `"${cardLabel(card)}" was already answered in another place.`
            : r.outcome === "restaled" ? `"${cardLabel(card)}" changed under the card. Ken asks again.`
            : r.outcome === "reasked" ? "Ken asks again, as a new record."
            : `Ken did not take the answer (${r.outcome}).`);
        }
      },
      () => setFailed(yes),
    ).finally(() => {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["pending"] });
    });
  };
  const done = said && saidText(card, said);
  const answers = (
    <>
      {/* a phone shows the short word, so the question keeps the line; the name is the card's own label */}
      <button type="button" className="btn sm" disabled={busy} aria-label={card.show.yes} title={card.show.yes}
        onClick={() => answer(true)}><span className="lf">{card.show.yes}</span><span className="ls">Yes</span></button>
      <button type="button" className="btn sm" disabled={busy} aria-label={card.show.no} title={card.show.no}
        onClick={() => answer(false)}><span className="lf">{card.show.no}</span><span className="ls">No</span></button>
    </>
  );
  const retry = (
    <>
      <p className="cerr"><Icon name="alert" />Not saved. Nothing changed.</p>
      <button type="button" className="btn sm" disabled={busy} onClick={() => answer(failed!)}>Try again</button>
    </>
  );
  return (
    <div className="cthw">
      <section className="cth card" aria-labelledby="q-thread">
        <button type="button" className="cthb" aria-expanded={more} onClick={() => setMore((m) => !m)}>
          <Icon name={typeIcon(card)} />
          <b className="q" id="q-thread">{card.show.question}</b>
          <Glyph name="down" />
        </button>
        <div className="cta">
          {done ? <><p className="cdone"><Icon name="check" />{done}</p>{back}</> : t.checking ? null : failed !== null ? retry : answers}
        </div>
      </section>
      {more && (
        <div className="cthx card ctxm">
          <span className="tyl"><Icon name={typeIcon(card)} />{card.title}</span>
          <p className="q">{card.show.question}</p>
          <p className="eff">
            <span><b>Yes:</b> {(card.show.effect ?? card.show.done)[0]}.</span>
            <span><b>No:</b> {(card.show.effect ?? card.show.done)[1]}.</span>
          </p>
          <Context card={card} now={now} />
        </div>
      )}
    </div>
  );
}
