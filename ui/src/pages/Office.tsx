// Office: the agents in a 3D room, each one's body showing its real state (office/model.ts has the rules), and a
// panel to work with them: a click on a body or a name opens that agent (its cards, its commitments, Give, Pause);
// Ken or "N wait for you" opens what needs you and what is due; the wall screen lists the agents on it. The open
// panel is in the URL (?p=<agent>, ?p=:ken, ?p=:remote), so a reload and Back keep it. The data: the tokens list and
// the open cards, read again each 30 s and after each action. `?demo` shows invented agents that change state every
// few seconds. This page and three.js load only when it opens (main.tsx).
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, tokens } from "../api";
import { TONES } from "../faces";
import { type Answers, useAnswers } from "../home/answers";
import { DueRail } from "../home/DueRail";
import "../home/home.css";
import { NeedsYou } from "../home/NeedsYou";
import { keyDo } from "../office/feel";
import { setSound, sound } from "../office/sound";
import { type Agent, type Doing, type Office as Room, demo, office } from "../office/model";
import "../office/office.css";
import { ART, type Layout, type Scene, mount } from "../office/scene";
import { Icon, Peek, State } from "../parts";
import { AgentPage } from "./Agents";

const WORD: Record<Doing, string> = { away: "paused", waiting: "waits for you", working: "working", dozing: "asleep", idle: "idle" };
const READ = 30_000;
const AFTER = [["tokens"], ["tasks"]];   // read again after an answer or a tick: the room's bodies change at once

export function Office() {
  const [sp, setSp] = useSearchParams();
  const isDemo = sp.has("demo"), open = sp.get("p");
  // the open panel lives in the URL, replaced in place: Back leaves the Office as one page, a reload keeps the panel
  const show = (k: string | null) => setSp((s) => {
    const n = new URLSearchParams(s);
    if (k) n.set("p", k);
    else n.delete("p");
    return n;
  }, { replace: true });
  const showRef = useRef(show);
  useEffect(() => { showRef.current = show; });
  const layout = useQuery({
    queryKey: ["office", "layout"], staleTime: Infinity,
    queryFn: () => fetch(`${ART}layout.json`).then((r) => {
      if (!r.ok) throw new Error(`the office layout: ${r.status}`);
      return r.json() as Promise<Layout>;
    }),
  });
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list, refetchInterval: READ, enabled: !isDemo });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending, refetchInterval: READ, enabled: !isDemo });
  // the clock: the demo's tick each 2 s; the real office counts minutes from it
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), isDemo ? 2000 : READ);
    return () => clearInterval(id);
  }, [isDemo]);
  const state = useMemo(() => {
    if (!layout.data) return null;
    const d = isDemo ? demo(Math.floor(now / 2000), now) : { principals: list.data ?? [], cards: cards.data ?? [] };
    return office(d.principals, d.cards, [...layout.data.spots].sort((x, y) => x.id.localeCompare(y.id)), now);   // desk1 first
  }, [layout.data, isDemo, now, list.data, cards.data]);

  const host = useRef<HTMLDivElement>(null), labels = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState<Scene | null>(null);
  const [failed, setFailed] = useState(false);
  const [loud, setLoud] = useState(sound.on);   // the room's sounds: off until you turn them on
  useEffect(() => {
    if (!layout.data || !host.current || !labels.current) return;
    let gone = false, made: Scene | null = null;
    mount(host.current, labels.current, layout.data, (k) => showRef.current(k === ":tray" ? ":ken" : k)).then((s) => {
      if (gone) return s.dispose();
      made = s;
      setScene(s);
    }, () => setFailed(true));
    return () => {
      gone = true;
      made?.dispose();
      setScene(null);
    };
  }, [layout.data]);
  // the room follows the state; in the demo, a card that leaves is answered (yes or no) and a plane flies now and then
  const was = useRef<Room | null>(null);
  useEffect(() => {
    if (!scene || !state) return;
    if (isDemo && was.current) {
      for (const a of was.current.agents) {
        if (a.doing === "waiting" && state.agents.find((b) => b.name === a.name)?.doing !== "waiting") scene.answered(a.name, Math.random() < 0.6);
      }
      const busy = state.agents.filter((a) => a.doing === "working" || a.doing === "idle");
      if (busy.length && Math.random() < 0.3) scene.gave(busy[Math.floor(Math.random() * busy.length)]!.name);
    }
    was.current = state;
    scene.set(state);
  }, [scene, state, isDemo]);
  useEffect(() => scene?.select(open), [scene, open]);
  // the keys: 1 to 8 open the agents in the order of their seats round the room, K Ken, Esc closes, + − 0 zoom
  const keys = useRef({ seated: [] as string[], open });
  useEffect(() => {
    keys.current = { seated: layout.data?.spots.flatMap((s) => state?.agents.find((a) => a.seat === s.id)?.name ?? []) ?? [], open };
  });
  useEffect(() => {
    if (!scene) return;
    const down = (e: KeyboardEvent) => {
      const at = e.target instanceof Element ? e.target : null;
      if (e.ctrlKey || e.metaKey || e.altKey || at?.closest("input, textarea, select, [contenteditable=true]")) return;
      const k = keyDo(e.key, keys.current.seated);
      if (!k || ("close" in k && (!keys.current.open || e.defaultPrevented))) return;
      e.preventDefault();
      if ("pick" in k) showRef.current(k.pick);
      else if ("close" in k) showRef.current(null);
      else if ("zoom" in k) scene.zoomBy(k.zoom);
      else scene.fit();
    };
    addEventListener("keydown", down);
    return () => removeEventListener("keydown", down);
  }, [scene]);

  if (layout.isError) return <State retry={() => void layout.refetch()}>Could not load the office: {layout.error.message}</State>;
  if (failed) return <State>This browser could not draw the office.</State>;
  const panel = open && state && { k: open, room: state, onClose: () => show(null), onOpen: show, scene };
  return (
    // tabIndex -1: a click on the room focuses it by mouse first, so the panel title it opens takes the focus with
    // no ring; a name reached by Tab and opened with Enter still shows it
    <div className="office" tabIndex={-1}>
      <div className="ofc" ref={host} aria-hidden="true" />
      <div className="ofl" ref={labels}>
        {state?.agents.map((a) => (
          <button key={a.name} type="button" data-k={a.name} aria-label={`${a.name}: ${WORD[a.doing]}`} title={WORD[a.doing]}
            className={`ag${a.doing === "waiting" ? " w" : ""}${open === a.name ? " on" : ""}`} onClick={() => show(a.name)}
            style={{ "--c": `#${TONES.dark[a.slot % TONES.dark.length]![0]}` } as CSSProperties}>
            <i />{a.name}
          </button>
        ))}
        {!!state?.cards && <button type="button" data-k=":tray" className="wt" onClick={() => show(":ken")}>{state.cards} {state.cards === 1 ? "waits" : "wait"} for you</button>}
        {!!state?.remote.length && <button type="button" data-k=":remote" onClick={() => show(":remote")}>{state.remote.length} more on the screen</button>}
      </div>
      {scene && (
        <div className="ofz">
          <button type="button" className="ib" aria-label="Zoom in" onClick={() => scene.zoomBy(1.25)}><Icon name="plus" /></button>
          <button type="button" className="ib" aria-label="Zoom out" onClick={() => scene.zoomBy(0.8)}><span aria-hidden="true">−</span></button>
          <button type="button" className="ib" aria-label="Fit the whole room" onClick={() => scene.fit()}><span aria-hidden="true">Fit</span></button>
          <button type="button" className="ib" aria-label="Sounds" aria-pressed={loud} title={loud ? "Sounds on" : "Sounds off"}
            onClick={() => {
              setSound(!loud);
              setLoud(!loud);
            }}><Speaker on={loud} /></button>
        </div>
      )}
      {!scene && <p className="ofw">Opening the office…</p>}
      {panel && (isDemo ? <Panel {...panel} /> : <LivePanel {...panel} />)}
    </div>
  );
}

/** The speaker: with its waves when the sounds are on, crossed out when they are off. */
function Speaker({ on }: { on: boolean }) {
  return (
    <svg className="si" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor" />
      {on ? <path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.2 6.5a7.8 7.8 0 0 1 0 11" /> : <path d="M16 9.5l5 5M21 9.5l-5 5" />}
    </svg>
  );
}

type PanelProps = { k: string; room: Room; onClose: () => void; onOpen: (k: string) => void; scene: Scene | null; answers?: Answers };

/** The panel with your real data: one useAnswers for every panel of this visit, so an answer's Undo outlives a switch
 *  to another agent; closing the panel sends it. */
function LivePanel(p: PanelProps) {
  const answers = useAnswers(AFTER, (c, yes) => c.who && p.scene?.answered(c.who, yes));   // the room plays each answer
  return <Panel {...p} answers={answers} />;
}

function Panel({ k, room, onClose, onOpen, scene, answers }: PanelProps) {
  const agent: Agent | undefined = [...room.agents, ...room.remote].find((a) => a.name === k);
  const demo = !answers && <p className="note">This is a demo: {k === ":ken" ? "the agents and their cards are" : `${k} is`} invented. Open the Office without ?demo to work with yours.</p>;
  const [kicker, title] = k === ":ken" ? ["At the counter", "Ken"] : k === ":remote" ? ["On the wall screen", `${room.remote.length} more agents`]
    : [agent ? WORD[agent.doing].replace(/^./, (c) => c.toUpperCase()) : "Agent", k];
  return (
    <Peek open onOpenChange={(o) => !o && onClose()} kicker={kicker} title={title}
      footer={k === ":ken" ? <><Link to="/">Open Home</Link><Link to="/ask">Ask Ken</Link></>
        : k !== ":remote" && answers ? <Link className="pfull" to={`/agents/${encodeURIComponent(k)}`}>Open the full page</Link> : undefined}>
      {k === ":remote" ? (
        <ul className="pkl">
          {room.remote.map((a) => (
            <li key={a.name}>
              <span className="x"><button type="button" className="lnk in pk" onClick={() => onOpen(a.name)}>{a.name}</button><small>{WORD[a.doing]}</small></span>
            </li>
          ))}
        </ul>
      ) : demo || (k === ":ken" ? <KenPanel answers={answers!} /> : <AgentPage name={k} answers={answers} onGave={() => scene?.gave(k)} />)}
    </Peek>
  );
}

/** Ken's panel: what needs you, as on Home, and what is due this week, with Assign to…. */
function KenPanel({ answers }: { answers: Answers }) {
  const [now] = useState(Date.now);
  const tasks = useQuery({ queryKey: ["tasks"], queryFn: () => api.tasks() });
  return (
    <div className="home okp">
      <NeedsYou {...answers.needs()} now={now} />
      <DueRail tasks={tasks.data?.tasks ?? []} ticks={answers.session.ticks} loading={tasks.isPending} failed={tasks.isError}
        retry={() => void tasks.refetch()} now={now} onTick={answers.tick} />
    </div>
  );
}
