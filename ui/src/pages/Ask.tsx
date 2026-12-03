// Ask: the owner's chat with the ledger. The text box is the main control. An empty thread has the box
// under the title; after the first send it docks at the bottom of the column. A turn starts with POST
// /turns (202) and is read until it ends: soon, then less often, and not while the tab is hidden.
//   /ask              the thread "chat"
//   /ask?thread=<key> another thread
//   /ask?card=<id>    a thread about one card, the card pinned on top (Home's "Discuss in Ask")
//   /ask?about=<id>   a new thread, the box filled with a question about that entry; nothing is sent
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { Unauthorized, api } from "../api";
import { CardHead, useThreadCard } from "../ask/CardHead";
import { POLL, type Turn, turns } from "../ask/client";
import { Composer } from "../ask/Composer";
import { Glyph, PeekCtx, type View } from "../ask/elements";
import { PeekBody, peekHead } from "../ask/PeekBody";
import { TurnView } from "../ask/Turn";
import "../ask/ask.css";
import { Context } from "../home/NeedsYou";
import { KEN } from "../home/model";
import { Face, Peek, State, toast } from "../parts";

const HINT = "Ken answers from your ledger: commitments, people, decisions, rules.";
const key = (thread: string) => ["turns", thread];

function put(qc: QueryClient, thread: string, t: Turn) {
  qc.setQueryData<Turn[]>(key(thread), (old = []) =>
    old.some((x) => x.turn_id === t.turn_id) ? old.map((x) => (x.turn_id === t.turn_id ? t : x)) : [...old, t]);
}

const failed = (e: unknown) => {
  if (e instanceof Unauthorized) window.location.assign("/login");
  return e instanceof Error ? e.message : String(e);
};

/** The name of the entry `?about=` names: a record's key ("people.mira_okafor"), else a commitment id. */
function useAbout(about: string): string | null {
  const dot = about.indexOf(".");
  const task = useQuery({ queryKey: ["context", about], queryFn: () => api.context(about), enabled: !!about && dot < 0 });
  if (!about) return null;
  if (dot > 0) return about.slice(dot + 1).replace(/_/g, " ");
  if (task.isPending) return null;
  return task.data?.task?.text ?? about;
}

export function Ask() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const card = params.get("card") ?? "";
  const about = params.get("about") ?? "";
  const [now] = useState(() => Date.now());
  const [fresh] = useState(() => `t${Date.now().toString(36)}`);
  const thread = card ? `card:${card}` : about ? fresh : params.get("thread") || "chat";
  const list = useQuery({
    queryKey: key(thread), queryFn: () => turns.thread(thread), enabled: !about,
    staleTime: Infinity, refetchOnWindowFocus: false,
  });
  const items = list.data ?? [];
  const loading = list.isPending && !about;   // a new ?about= thread has nothing to load
  const tc = useThreadCard(card);

  const aboutName = useAbout(about);
  const [draft, setDraft] = useState<string | null>(null); // null: the box still holds the ?about= question
  const value = draft ?? (aboutName ? `What do you know about ${aboutName}?` : "");
  const [sending, setSending] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const working = items.find((t) => t.status === "working");
  const busy = !!sending || !!working;

  const send = (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setSending(t);
    setDraft("");
    turns.start(t, thread, card || undefined).then(
      (turn) => {
        put(qc, thread, turn);
        if (about) setParams({ thread }, { replace: true });   // a reload finds this thread again
      },
      (e: unknown) => {
        setDraft((d) => d || text);   // your words stay in the box
        toast(`Not sent: ${failed(e)}`);
      },
    ).finally(() => setSending(null));
  };

  const stop = () => {
    if (!working || stopping) return;
    setStopping(true);
    turns.stop(working.turn_id).then((t) => put(qc, thread, t), (e: unknown) => toast(`Could not stop: ${failed(e)}`))
      .finally(() => setStopping(false));
  };

  const thumb = (t: Turn, v: Turn["thumb"]) => {
    put(qc, thread, { ...t, thumb: v });
    turns.thumb(t.turn_id, v).catch((e: unknown) => {
      put(qc, thread, t);
      toast(`Thumb not saved: ${failed(e)}`);
    });
  };

  // read the working turn until it ends: soon, then less often; not while the tab is hidden
  const wid = working?.turn_id;
  useEffect(() => {
    if (!wid) return;
    let delay = POLL.first;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight = false;
    let dead = false;
    const later = () => {
      timer = setTimeout(tick, delay);
      delay = Math.min(delay * POLL.grow, POLL.max);
    };
    function tick() {
      timer = undefined;
      if (document.visibilityState === "hidden") return;   // shown again: see `shown`
      inflight = true;
      turns.get(wid!).then(
        (t) => {
          if (dead) return;
          put(qc, thread, t);
          if (t.status === "working") later();
          else if (t.steps.some((s) => s.write)) void qc.invalidateQueries({ queryKey: ["pending"] });   // a write may raise a card
        },
        (e: unknown) => {
          if (dead) return;
          if (e instanceof Unauthorized) window.location.assign("/login");
          else later();
        },
      ).finally(() => (inflight = false));
    }
    const shown = () => {
      if (document.visibilityState !== "visible" || inflight || dead) return;
      clearTimeout(timer);
      delay = POLL.first;
      tick();
    };
    later();
    document.addEventListener("visibilitychange", shown);
    return () => {
      dead = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [wid, thread, qc]);

  // follow the newest message: always after you send, else only when you are at the bottom already
  const end = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    const onScroll = () => (atEnd.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  const lastT = items.at(-1);
  const count = items.length + (sending ? 1 : 0);
  const seen = useRef(0);
  useLayoutEffect(() => {
    const grew = count > seen.current;
    seen.current = count;
    if (grew || atEnd.current) end.current?.scrollIntoView?.({ block: "end" });
  }, [count, lastT?.status, lastT?.steps.length]);

  const [stack, setStack] = useState<View[]>([]);
  const top = stack.at(-1);
  const [kicker, title] = top ? peekHead(top) : ["", ""];

  const first = !card && !loading && !items.length && !sending;
  const composer = (
    <Composer value={value} onChange={setDraft} onSend={() => send(value)} onStop={stop} working={busy}
      canStop={!!working && !stopping} placeholder={card ? "Ask about this card" : "Ask about your ledger"} />
  );
  return (
    <PeekCtx.Provider value={{ open: (v) => setStack([v]), now }}>
      <div className={first ? "askp first" : "askp"}>
        <h1>Ask</h1>
        {first ? (
          <>
            <p className="hint">{HINT}</p>
            {composer}
          </>
        ) : (
          <>
            {card && <CardHead t={tc} now={now} />}
            <div className="thread">
              {tc.card && (
                <div className="mkn">
                  <Face actor={KEN} size={32} />
                  <div className="mb">
                    <p className="lead">This is what the ledger holds on this card.</p>
                    <div className="card ctxm"><Context card={tc.card} now={now} /></div>
                  </div>
                </div>
              )}
              {loading ? <State>Loading the conversation…</State>
                : list.isError ? <State retry={() => void list.refetch()}>Could not load the conversation.</State>
                : items.map((t, i) => (
                  <TurnView key={t.turn_id} turn={t} last={i === items.length - 1 && !sending} next={items[i + 1]}
                    busy={busy} onSend={send} onThumb={thumb} />
                ))}
              {sending && (
                <div className="thx">
                  <div className="mu sending">{sending}</div>
                  <span className="mst">Sending</span>
                </div>
              )}
            </div>
            <div ref={end} />
            {composer}
          </>
        )}
      </div>
      <Peek open={!!top} onOpenChange={(o) => !o && setStack([])} title={title}
        kicker={<>{stack.length > 1 && (
          <button type="button" className="lnk in" onClick={() => setStack((s) => s.slice(0, -1))}><Glyph name="back" />Back</button>
        )}{stack.length > 1 && " · "}{kicker}</>}>
        <PeekCtx.Provider value={{ open: (v) => setStack((s) => [...s, v]), now }}>
          {top && <PeekBody key={stack.length} view={top} />}
        </PeekCtx.Provider>
      </Peek>
    </PeekCtx.Provider>
  );
}
