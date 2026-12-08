// A card thread's pinned card: Home's card template (its tag, the question, now and proposed, who asks, the
// answers and what each does), on top while you talk about it. On a desktop it scrolls with the thread; once it is out
// of view, and always on a phone, it is one line pinned on top: its tag and the question. Its place keeps its height
// and the line lies over the thread, so nothing below moves. A tap on the line opens the whole card over the thread;
// a second tap closes it. The answers call `decide`, the same path as Home, never the chat
// loop. An answer gives way to what you said in the same row. A card you answered (here, on Home, or before a
// reload) keeps its place and says what you said; its thread is read-only then (the engine refuses a turn: 409).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router";
import { type Card, api, callTool } from "../api";
import { Answers, AskedBy, NowProposed } from "../home/NeedsYou";
import { cardLabel } from "../home/model";
import { Icon, toast } from "../parts";
import { DAY, hm, isoLocal, parseLocal, startOfDay } from "../time";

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

/** One line: always on a phone; on a desktop once the card is out of view. `gone` is the card's height then:
 *  its place keeps that height, so nothing moves. `place` takes the element that holds the card's place. */
function useOneLine() {
  const [phone, setPhone] = useState(false);
  const [gone, setGone] = useState<number | null>(null);
  const [el, place] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const q = window.matchMedia?.("(max-width: 899px)");
    const f = () => setPhone(!!q?.matches);
    f();
    q?.addEventListener("change", f);
    return () => q?.removeEventListener("change", f);
  }, []);
  useEffect(() => {
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => {
      if (e) setGone((h) => (!e.isIntersecting && e.boundingClientRect.top < 0 ? (h ?? e.boundingClientRect.height) : null));
    });
    io.observe(el);
    return () => io.disconnect();
  }, [el]);
  return { phone, gone, place };
}

const tick = <span className="okd"><Icon name="check" /></span>;

export function CardHead({ t }: { t: ReturnType<typeof useThreadCard> }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<boolean | null>(null); // the answer that did not save
  const [open, setOpen] = useState(false); // the whole card, over the thread, while it is one line
  const { phone, gone, place } = useOneLine();
  const small = phone || gone !== null;
  const { card, said } = t;
  if (t.loading || (t.checking && !card)) return null;

  const back = <Link className="lnk bk" to="/">{t.left ? `Back to Needs you (${t.left})` : "Back to Home"}</Link>;
  const saidText = (c: Card | undefined, s: Said) =>
    `${c && s.yes !== null ? c.show.done[s.yes ? 0 : 1] : s.yes === null ? `You answered: ${s.word.replace(/_/g, " ")}` : `You said ${s.yes ? "yes" : "no"}`} · ${hm(s.at)}`;
  const pin = (cls: string, body: ReactNode) => {
    const over = !phone && gone !== null && cls.includes("small");   // a desktop line, over the thread
    return (
      <>
        <div className={over ? `${cls} ov` : cls} ref={over || phone ? undefined : place}>
          <section className="cth card nc" aria-label="The card this thread is about">{body}</section>
        </div>
        {over && <div ref={place} style={{ height: gone }} />}
      </>
    );
  };
  if (!card || (!t.open && !said && !t.checking)) {
    // closed, and nothing in this tab or the log says how: Ken replaced it (or it is older than 30 days)
    return pin("cthw", (
      <div className="prow">
        {said?.about && <span className="dim">{said.about.slice(said.about.indexOf(":") + 1).split(".").pop()!.replace(/_/g, " ")}</span>}
        <p className="cdone">{tick}{said ? saidText(undefined, said) : "This card is no longer open. Ken replaced it, or you answered it."}</p>
        {back}
      </div>
    ));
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
          setOpen(false);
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
  const effect = card.show.effect ?? card.show.done;
  const title = <><span className="tag">{card.title}</span><span className="q" id="q-thread">{card.show.question}</span></>;
  // one line: the tag and the question; after an answer, what you said
  if (small && !open) {
    return pin("cthw small", (
      <button type="button" className="ph1" aria-expanded={false} onClick={() => setOpen(true)}>
        {done ? <span className="cdone">{tick}<span>{done}</span></span> : title}
      </button>
    ));
  }
  return pin(small ? "cthw small open" : "cthw", (
    <>
      {small ? <button type="button" className="ph1" aria-expanded onClick={() => setOpen(false)}>{title}</button>
        : <div className="ph1">{title}</div>}
      <NowProposed card={card} />
      <AskedBy card={card} />
      <div className="prow">
        {done ? <><p className="cdone">{tick}{done}</p>{back}</>
          : t.checking ? null
          : failed !== null ? (
            <>
              <p className="cerr"><Icon name="alert" />Not saved. Nothing changed.</p>
              <button type="button" className="btn" disabled={busy} onClick={() => answer(failed)}>Try again</button>
            </>
          ) : (
            <>
              <div className="a"><Answers card={card} busy={busy} onAnswer={(_, yes) => answer(yes)} describe="q-thread eff-thread" /></div>
              <p className="hint" id="eff-thread">If yes: {effect[0]}. · If no: {effect[1]}.</p>
            </>
          )}
      </div>
    </>
  ));
}
