// Ask: the owner's chat with the ledger. The text box is the main control. An empty thread has one line on
// what Ken answers from, the box under it and questions to start with; after the first send the box docks at
// the bottom of the column. A turn starts with POST /turns (202) and is read until it ends: soon,
// then less often, and not while the tab is hidden.
//   /ask              the thread "chat"
//   /ask?thread=<key> another thread
//   /ask?card=<id>    a thread about one card, the card pinned on top (Home's "Discuss in Ask"); read-only
//                     once the card is closed
//   /ask?about=<key>  a new thread, the box filled with a question about that record; nothing is sent
//   /ask + state.ask  the box filled with a question from Home's all clear (never from the URL); nothing is sent
// "Chats" by the title lists the threads (GET /threads): the main chat first, then the newest.
import * as Popover from "@radix-ui/react-popover";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { Unauthorized } from "../api";
import { CardHead, useThreadCard } from "../ask/CardHead";
import { HttpError, POLL, type Turn, turns } from "../ask/client";
import { Composer } from "../ask/Composer";
import { Glyph, PeekCtx, type View } from "../ask/elements";
import { useHints } from "../ask/hints";
import { PeekBody, peekHead } from "../ask/PeekBody";
import { TurnView } from "../ask/Turn";
import "../ask/ask.css";
import { Context } from "../home/NeedsYou";
import { KEN } from "../home/model";
import { EntryPeek } from "../ledger/Entry";
import { PeekLinks } from "../ledger/shared";
import { Boundary, Face, Icon, Peek, State, toast } from "../parts";
import { ago, parseLocal } from "../time";

const HINT = "Ken answers from your ledger: commitments, people, decisions, rules.";
const key = (thread: string) => ["turns", thread];
// a record's key as the engine's util.slug writes it: its kind, a dot, Unicode letters and digits joined
// by "_" (Cyrillic, CJK too). No spaces or punctuation: never free text from a URL.
const RECORD = /^[a-z]{2,32}\.[\p{L}\p{N}_]{1,64}$/u;

function put(qc: QueryClient, thread: string, t: Turn) {
  qc.setQueryData<Turn[]>(key(thread), (old = []) =>
    old.some((x) => x.turn_id === t.turn_id) ? old.map((x) => (x.turn_id === t.turn_id ? t : x)) : [...old, t]);
}

const failed = (e: unknown) => {
  if (e instanceof Unauthorized) window.location.assign("/login");
  return e instanceof Error ? e.message : String(e);
};

export function Ask() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const card = params.get("card") ?? "";
  const about = RECORD.test(params.get("about") ?? "") ? params.get("about")! : "";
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
  const asked = (useLocation().state as { ask?: unknown } | null)?.ask;
  const prefill = about ? `What do you know about ${about.slice(about.indexOf(".") + 1).replace(/_/g, " ")}?`
    : typeof asked === "string" ? asked : "";

  // the words on their way, per thread: a switch of threads during the POST leaves the other thread free
  const [sending, setSending] = useState<Record<string, string>>({});
  const pending = sending[thread];
  const [stopping, setStopping] = useState(false);
  const working = items.find((t) => t.status === "working");
  // the list must be in first: a send before it would be overwritten by it, then refused (409)
  const busy = !!pending || !!working || loading || tc.ended;
  const first = !card && !loading && !items.length && !pending;

  const send = useCallback((text: string): Promise<boolean> => {
    const t = text.trim();
    if (!t || busy) return Promise.resolve(false);
    const th = thread;
    setSending((s) => ({ ...s, [th]: t }));
    return turns.start(t, th, card || undefined).then(
      (turn) => {
        put(qc, th, turn);
        if (about) setParams({ thread: th }, { replace: true });   // a reload finds this thread again
        return true;
      },
      (e: unknown) => {
        // another tab works in this thread: read it, so its turn shows
        // (a card thread: or its card closed, so read the cards too, and the thread turns read-only)
        if (e instanceof HttpError && e.status === 409) {
          void qc.invalidateQueries({ queryKey: key(th) });
          if (card) void qc.invalidateQueries({ queryKey: ["pending"] });
        }
        toast(`Not sent: ${failed(e)}`);
        return false;
      },
    ).finally(() => setSending((s) => {
      const rest = { ...s };
      delete rest[th];
      return rest;
    }));
  }, [busy, thread, card, about, qc, setParams]);

  const stop = () => {
    if (!working || stopping) return;
    setStopping(true);
    turns.stop(working.turn_id).then((t) => put(qc, thread, t), (e: unknown) => toast(`Could not stop: ${failed(e)}`))
      .finally(() => setStopping(false));
  };

  const thumb = useCallback((t: Turn, v: Turn["thumb"]) => {
    put(qc, t.thread, { ...t, thumb: v });
    turns.thumb(t.turn_id, v).catch((e: unknown) => {
      put(qc, t.thread, t);
      toast(`Thumb not saved: ${failed(e)}`);
    });
  }, [qc]);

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

  // follow the newest message: always after you send; else when the thread grows (an answer, the card's
  // context loading) while you are at the bottom. The thread's padding keeps the newest above the box.
  const end = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const toEnd = () => end.current?.scrollIntoView?.({ block: "end" });
  useEffect(() => {
    // only your own scroll up lets go of the end: content that grows above or below moves nothing here
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      if (y < lastY - 2) atEnd.current = false;
      else if (window.innerHeight + y >= document.documentElement.scrollHeight - 160) atEnd.current = true;
      lastY = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    const el = body.current;
    const grew = typeof ResizeObserver === "undefined" || !el ? null : new ResizeObserver(() => atEnd.current && toEnd());
    if (el) grew?.observe(el);
    return () => {
      window.removeEventListener("scroll", onScroll);
      grew?.disconnect();
    };
  }, [first]);
  const count = items.length + (pending ? 1 : 0);
  const seen = useRef(0);
  useLayoutEffect(() => {
    if (count > seen.current) {
      atEnd.current = true;
      toEnd();
    }
    seen.current = count;
  }, [count]);

  const [stack, setStack] = useState<View[]>([]);
  const top = stack.at(-1);
  // stable, so a poll or a key does not draw every name in the thread again
  const peek = useMemo(() => ({ open: (v: View) => setStack([v]), now }), [now]);
  const inPeek = useMemo(() => ({ open: (v: View) => setStack((s) => [...s, v]), now }), [now]);
  const [kicker, title] = top ? peekHead(top) : ["", ""];

  return (
    <EntryPeek>
    <PeekCtx.Provider value={peek}>
      <div className={first ? "askp first" : "askp"}>
        <div className="atop">
          <h1 className="sr-only">Ask</h1>
          {first && <p className="intro">{HINT}</p>}
          <Chats current={thread} now={now} />
        </div>
        {!first && card && <CardHead key={card} t={tc} />}
        {!first && (
          <div className="thread" ref={body}>
            {tc.card && (
              <div className="mkn">
                <Face actor={KEN} size={24} />
                <div className="mb">
                  <p className="lead">This is what the ledger holds on this card.</p>
                  <div className="ctxm"><Boundary><Context card={tc.card} now={now} bare /></Boundary></div>
                </div>
              </div>
            )}
            {loading ? <State>Loading the conversation…</State>
              : list.isError ? <State retry={() => void list.refetch()}>Could not load the conversation.</State>
              : items.map((t, i) => (
                <TurnView key={t.turn_id} turn={t} last={i === items.length - 1 && !pending} next={items[i + 1]}
                  busy={busy} onSend={send} onThumb={thumb} />
              ))}
            {pending && (
              <div className="thx">
                <div className="mu sending">{pending}</div>
                <span className="mst">Sending</span>
              </div>
            )}
          </div>
        )}
        {!first && <div className="aend" ref={end} />}
        {/* one place in the tree in both layouts, so the box keeps your words when the thread starts */}
        {tc.ended ? <div className="dock"><p className="cro">This card is closed. The chat is read-only.</p></div>
          : <Composer prefill={prefill} onSend={send} onStop={stop} working={!!working} canSend={!busy}
            canStop={!!working && !stopping} placeholder={card ? "Ask about this card" : "Ask about your ledger"} />}
        {first && <Hints busy={busy} onSend={send} />}
      </div>
      <Peek open={!!top} onOpenChange={(o) => !o && setStack([])} title={title}
        kicker={<>{stack.length > 1 && (
          <button type="button" className="lnk in" onClick={() => setStack((s) => s.slice(0, -1))}><Glyph name="back" />Back</button>
        )}{stack.length > 1 && " · "}{kicker}</>}>
        <PeekCtx.Provider value={inPeek}>
          <PeekLinks.Provider value={null}>
            {top && <Boundary key={stack.length}><PeekBody view={top} /></Boundary>}
          </PeekLinks.Provider>
        </PeekCtx.Provider>
      </Peek>
    </PeekCtx.Provider>
    </EntryPeek>
  );
}

/** Questions to start with, from your own ledger. A click sends one. */
function Hints({ busy, onSend }: { busy: boolean; onSend: (text: string) => Promise<boolean> }) {
  const qs = useHints();
  return (
    <div className="hints ahints" role="group" aria-label="Questions to start with">
      {qs?.map((q) => (
        <button key={q} type="button" className="btn" disabled={busy} onClick={() => void onSend(q)}><span>{q}</span></button>
      ))}
    </div>
  );
}

/** The list of chats, behind a quiet link: the main chat first, then the newest threads. A closed card's
 * thread is muted. It reads the list each time it opens. */
function Chats({ current, now }: { current: string; now: number }) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="lnk achats"><Icon name="chat" />Chats</button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="pop chs" side="bottom" align="end" sideOffset={6} collisionPadding={16} aria-label="Chats">
          <ChatList current={current} now={now} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ChatList({ current, now }: { current: string; now: number }) {
  const q = useQuery({ queryKey: ["threads"], queryFn: turns.threads });
  if (q.isPending) return <State>Loading the chats…</State>;
  if (q.isError) return <State retry={() => void q.refetch()}>Could not load the chats.</State>;
  const main = q.data.find((t) => t.thread === "chat");
  const list = [{ thread: "chat", title: "Main chat", at: main?.at ?? null, card_id: null, open: null },
    ...q.data.filter((t) => t.thread !== "chat")];
  return (
    <ul className="chl">
      {list.map((t) => (
        <li key={t.thread}>
          <Popover.Close asChild>
            <Link to={t.thread === "chat" ? "/ask" : t.card_id ? `/ask?card=${encodeURIComponent(t.card_id)}` : `/ask?thread=${encodeURIComponent(t.thread)}`}
              className={t.open === false ? "dim" : undefined} aria-current={t.thread === current ? "page" : undefined}>
              {t.card_id && <small>Card</small>}
              <span>{t.title}</span>
              {t.at && <time>{ago(parseLocal(t.at), now)}</time>}
            </Link>
          </Popover.Close>
        </li>
      ))}
    </ul>
  );
}
