// Office: the agents in a 3D room, each one's body showing its real state (office/model.ts has the rules). The data:
// the tokens list and the open cards, read again each 30 s. `?demo` shows invented agents that change state every few
// seconds. This page and three.js load only when it opens (main.tsx).
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { api, tokens } from "../api";
import { TONES } from "../faces";
import { type Doing, demo, office } from "../office/model";
import "../office/office.css";
import { ART, type Layout, type Scene, mount } from "../office/scene";
import { State } from "../parts";

const WORD: Record<Doing, string> = { away: "paused", waiting: "waits for you", working: "working", dozing: "asleep", idle: "idle" };
const READ = 30_000;

export function Office() {
  const isDemo = new URLSearchParams(useLocation().search).has("demo");
  const navigate = useNavigate();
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
  useEffect(() => {
    if (!layout.data || !host.current || !labels.current) return;
    let gone = false, made: Scene | null = null;
    const go = (key: string) => navigate(key === ":tray" ? "/" : key === ":remote" ? "/agents" : `/agents/${encodeURIComponent(key)}`);
    mount(host.current, labels.current, layout.data, go).then((s) => {
      if (gone) return s.dispose();
      made = s;
      setScene(s);
    }, () => setFailed(true));
    return () => {
      gone = true;
      made?.dispose();
      setScene(null);
    };
  }, [layout.data, navigate]);
  useEffect(() => {
    if (scene && state) scene.set(state);
  }, [scene, state]);

  if (layout.isError) return <State retry={() => void layout.refetch()}>Could not load the office: {layout.error.message}</State>;
  if (failed) return <State>This browser could not draw the office.</State>;
  return (
    <div className="office">
      <div className="ofc" ref={host} aria-hidden="true" />
      <div className="ofl" ref={labels}>
        {state?.agents.map((a) => (
          <Link key={a.name} data-k={a.name} className={a.doing === "waiting" ? "ag w" : "ag"} to={`/agents/${encodeURIComponent(a.name)}`} aria-label={`${a.name}: ${WORD[a.doing]}`}
            title={WORD[a.doing]} style={{ "--c": `#${TONES.dark[a.slot % TONES.dark.length]![0]}` } as CSSProperties}>
            <i />{a.name}
          </Link>
        ))}
        {!!state?.cards && <Link data-k=":tray" className="wt" to="/">{state.cards} {state.cards === 1 ? "waits" : "wait"} for you</Link>}
        {!!state?.remote.length && <Link data-k=":remote" to="/agents">{state.remote.length} more on the screen</Link>}
      </div>
      {!scene && <p className="ofw">Opening the office…</p>}
    </div>
  );
}
