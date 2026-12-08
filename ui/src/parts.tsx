// Shared parts for every screen: icons, faces, the peek panel, toasts and the states of a block.
import * as Dialog from "@radix-ui/react-dialog";
import { Component, type CSSProperties, type PointerEvent, type ReactNode, createContext, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { type Mood, faceUri, hash, useFacesReady } from "./faces";

// ── icons: 16 px, one stroke ──
const PATHS = {
  alert: "M8 2.5l6 11H2zM8 6.8v3M8 11.7v.1",
  arrow: "M3 8h10M9.5 4.5 13 8l-3.5 3.5",
  chat: "M2.5 3.5h11v7.5h-6L4.5 13.5V11h-2z",
  check: "M3 8.5l3.2 3.2L13 4.5",
  commitment: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM5.5 8.2l1.8 1.8 3.2-3.5",
  decision: "M3.5 14V2.5M3.5 3h8.5l-1.8 2.7L12 8.5H3.5",
  back: "M10 4 6 8l4 4",
  inbox: "M2 9h3.5l1 2h3l1-2H14M2 9l1.8-5.5h8.4L14 9v3.5a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5z",
  go: "M6 4l4 4-4 4",
  out: "M9.5 2.5h4v4M13.5 2.5 8 8M11.5 9.5v3.5a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5h3.5",
  pen: "M10.5 2.5l3 3-8 8H2.5v-3zM9 4l3 3",
  person: "M8 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.5c0-2.5 2.2-4 5-4s5 1.5 5 4",
  plus: "M8 3v10M3 8h10",
  project: "M2 4.5V12a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1H8L6.5 3.5H3A1 1 0 0 0 2 4.5z",
  rule: "M2.5 3h4A1.5 1.5 0 0 1 8 4.5v9A1.5 1.5 0 0 0 6.5 12h-4zM13.5 3h-4A1.5 1.5 0 0 0 8 4.5v9A1.5 1.5 0 0 1 9.5 12h4z",
  asset: "M4 2h5l3 3v9H4zM9 2v3h3",
  x: "M4 4l8 8M12 4l-8 8",
  // the shell's pages, as v10 draws them
  home: "M2.5 7.2 8 2.8l5.5 4.4v6a.5.5 0 0 1-.5.5H9.6V10H6.4v3.7H3a.5.5 0 0 1-.5-.5z",
  ledger: "M3.5 2.5h8a1.5 1.5 0 0 1 1.5 1.5v9.5h-8A1.5 1.5 0 0 1 3.5 12zM3.5 12A1.5 1.5 0 0 1 5 10.5h8M6.5 5.5h4",
  chart: "M2.5 13.5h11M4.5 11V8.5M8 11V4.5M11.5 11V7",
  agents: "M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM1.5 13.5c0-2.4 2-4 4.5-4s4.5 1.6 4.5 4M10.8 2.7a2.4 2.4 0 0 1 0 4.6M12.3 9.7c1.4.5 2.2 1.8 2.2 3.8",
  settings: "M2.5 4.5h6.2M11.8 4.5h1.7M2.5 11.5h1.7M7.3 11.5h6.2M10.2 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5.8 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
  // the platforms an agent runs on: its face's badge
  terminal: "M3 4.5 6.5 8 3 11.5M8 12h5",
  brackets: "M5.5 3.5 2 8l3.5 4.5M10.5 3.5 14 8l-3.5 4.5",
  clip: "M10.5 5.5 6.2 9.8a1.4 1.4 0 0 0 2 2l4.6-4.6a2.8 2.8 0 0 0-4-4L4.2 7.8a4.2 4.2 0 0 0 6 6l3.3-3.3",
  search: "M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM10.6 10.6 14 14",
  nodes: "M3.5 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM12.5 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM12.5 14a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM5 7.2 11 4M5 8.8l6 3.6",
  plug: "M6 2.5v3M10 2.5v3M4.5 5.5h7V8a3.5 3.5 0 0 1-7 0zM8 11.5v2",
};
export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="si" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

// the Ken mark: a 7×7 dot grid, each row's radii (0 = no dot)
const MARK = [
  [0, 0, 1.35, 1.26, 1.08, 0, 0], [0, 1.43, 1.42, 1.32, 1.15, 0.91, 0], [1.37, 1.43, 1.38, 1.27, 1.11, 0.89, 0.6],
  [1.3, 1.34, 1.29, 1.17, 1.02, 0.8, 0.6], [1.13, 1.19, 1.14, 1.03, 0.87, 0.65, 0.6],
  [0, 0.96, 0.93, 0.83, 0.66, 0.6, 0], [0, 0, 0.61, 0.6, 0.6, 0, 0],
];
export function KenMark() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <g fill="currentColor">
        {MARK.flatMap((row, y) =>
          row.map((r, x) => (r ? <circle key={`${x}-${y}`} cx={1.43 + x * 2.857} cy={1.43 + y * 2.857} r={r} /> : null)),
        )}
      </g>
    </svg>
  );
}

// ── faces. Agents and people never look alike: an agent is a Thumbs face in its seal, a person a Notionists
// face on a round sand disc, Ken itself its mark. ──
export type Actor = { key: string; kind: "agent" | "person" | "you" | "ken" | "unknown"; name: string };

/** The platform an agent runs on, as its badge glyph. */
export function platformIcon(platform: string | null | undefined): IconName | null {
  const p = (platform ?? "").toLowerCase();
  return !p ? null : p.includes("claude") ? "terminal" : p.includes("codex") ? "brackets" : p.includes("paperclip") ? "clip"
    : p.includes("grok") ? "search" : p.includes("n8n") ? "nodes" : "plug";
}

// v10 sealSvg: each agent's seal (shape and tilt from its name), on a 40×40 grid. The face inside stays upright.
const poly = (n: number, r: number, rot: number, r2 = r) => Array.from({ length: n }, (_, i) => {
  const a = (i / n) * Math.PI * 2 + rot, rr = i % 2 ? r2 : r;
  return `${(20 + rr * Math.cos(a)).toFixed(2)},${(20 + rr * Math.sin(a)).toFixed(2)}`;
}).join(" ");
const SEALS: [ReactNode, number][] = [
  [<rect x="3.5" y="3.5" width="33" height="33" rx="4" />, -6],
  [<circle cx="20" cy="20" r="17.5" />, 8],
  [<polygon points={poly(6, 18.6, Math.PI / 6)} />, 0],
  [<polygon points={poly(32, 18.6, 0, 16.4)} />, -10],
];

/** Each agent's platform, by name, from the tokens list (the Shell's one query). A name with no token is not in it. */
export const Platforms = createContext<ReadonlyMap<string, string | null>>(new Map());

/** `platform`: the badge; leave it out to take the agent's platform from `Platforms`, null for no badge.
 *  `mood`: an agent's other look, drawn over its face in an image of class "md" that a picture fades in and out. */
export function Face({ actor, size = 24, platform, off = false, mood }: { actor: Actor; size?: number; platform?: string | null; off?: boolean; mood?: Mood }) {
  useFacesReady();
  const known = useContext(Platforms);
  const letter = actor.name.charAt(0).toUpperCase() || "?";
  if (actor.kind === "agent") {
    const uri = faceUri("agent", actor.name);
    const alt = mood && uri ? faceUri("agent", actor.name, mood) : null;
    const [shape, tilt] = SEALS[hash(actor.name) % SEALS.length]!;
    const badge = platformIcon(platform === undefined ? known.get(actor.name) : platform);
    return (
      <span className={`fc ag${off ? " zz" : ""}`} style={{ "--s": `${size}px` } as CSSProperties} aria-hidden="true">
        <span className="fi">
          <svg viewBox="0 0 40 40">
            <g className="seal-s" transform={`rotate(${tilt} 20 20)`}>{shape}</g>
            {uri ? <image href={uri} x="7.5" y="8" width="25" height="25" /> : <text className="seal-t" x="20" y="24.5">{letter}</text>}
            {alt && <image className="md" href={alt} x="7.5" y="8" width="25" height="25" />}
          </svg>
        </span>
        {badge && <span className="rb"><Icon name={badge} /></span>}
      </span>
    );
  }
  const uri = actor.kind === "person" || actor.kind === "you" ? faceUri("person", actor.key) : null;
  const cls = actor.kind === "ken" ? "jd" : actor.kind === "unknown" ? "un" : "hu";
  return (
    <span className={`fc ${cls}${off ? " zz" : ""}`} style={{ "--s": `${size}px` } as CSSProperties} aria-hidden="true">
      <span className="fi">{uri ? <img src={uri} alt="" /> : actor.kind === "ken" ? <KenMark /> : letter}</span>
    </span>
  );
}

/** Ken's character, for a page with nothing in it yet: its calm face, breathing slowly; its mark while the
 *  faces load or when they are off. */
export function KenCharacter({ size = 64 }: { size?: number }) {
  useFacesReady();
  const uri = faceUri("ken", "ken");
  return (
    <span className="kch" style={{ "--s": `${size}px` } as CSSProperties} aria-hidden="true">
      {uri ? <img src={uri} alt="" /> : <Face actor={{ key: "ken", kind: "ken", name: "Ken" }} size={size} />}
    </span>
  );
}

// ── the peek: one panel for a closer look. A desktop: a panel at the right, and from 1280 px with a mouse it
// pushes the page aside, so nothing hides behind it; the page stays live, and only Esc or × closes it. A phone
// (below 900 px): a sheet over a dim layer; a tap on the layer, a swipe down on its top, Esc or × closes it.
// Focus goes to the title when it opens or its title changes, and back to what opened it when it closes (or to
// `returnTo`, then `fallback` when that is gone). ──
const PHONE = "(max-width: 899px)";
const phoneNow = () => typeof matchMedia === "function" && matchMedia(PHONE).matches;
function usePhone() {
  return useSyncExternalStore((f) => {
    if (typeof matchMedia !== "function") return () => {};
    const q = matchMedia(PHONE);
    q.addEventListener("change", f);
    return () => q.removeEventListener("change", f);
  }, phoneNow);
}

export function Peek(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kicker: ReactNode;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  fallback?: () => HTMLElement | null;
  returnTo?: () => HTMLElement | null;
}) {
  const opener = useRef<HTMLElement | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const y0 = useRef<number | null>(null);
  const phone = usePhone();
  const { open, title: name } = props;
  useEffect(() => {   // a new entry in the same panel: its title takes the focus, as on open
    if (open) title.current?.focus({ preventScroll: true });
  }, [open, name]);
  // the sheet: drag its top down to close it
  const drag = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      if (!phoneNow() || (e.target as HTMLElement).closest("button")) return;
      y0.current = e.clientY;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
      if (y0.current !== null && panel.current) panel.current.style.transform = `translateY(${Math.max(0, e.clientY - y0.current)}px)`;
    },
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
      if (y0.current === null) return;
      const dy = e.clientY - y0.current;
      y0.current = null;
      if (panel.current) panel.current.style.transform = "";
      if (dy > 80) props.onOpenChange(false);
    },
  };
  return (
    <Dialog.Root open={open} onOpenChange={props.onOpenChange} modal={phone}>
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content
          ref={panel}
          className="peek"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            opener.current = document.activeElement as HTMLElement | null;
            title.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const back = props.returnTo?.() ?? opener.current;
            const el = back?.isConnected ? back : props.fallback?.();
            el?.focus({ preventScroll: true });
          }}
          onInteractOutside={(e) => !phone && e.preventDefault()}   // the page beside it stays live
        >
          <div className="pkh" {...drag}>
            <div className="x">{props.kicker}</div>
            <Dialog.Close className="ib" aria-label="Close">
              <Icon name="x" />
            </Dialog.Close>
          </div>
          <div className="pkb">
            <Dialog.Title ref={title} tabIndex={-1}>{props.title}</Dialog.Title>
            {props.children}
          </div>
          {props.footer && <div className="pkft">{props.footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ── toasts: a short line, then gone. They sit where no control is (over the sidebar's empty space on a
// desktop) and take no clicks, so they never block one. ──
let toasts: { id: number; text: string }[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());

export function toast(text: string) {
  const id = ++seq;
  toasts = [...toasts, { id, text }].slice(-3);
  emit();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  }, 4000);
}

/** Copies `text`, and says so in a toast. True when it copied. */
export function copy(text: string, what: string): Promise<boolean> {
  return navigator.clipboard.writeText(text).then(
    () => (toast(`Copied the ${what}.`), true),
    () => (toast("Could not copy: select the text and copy it."), false),
  );
}

export function Toasts() {
  const list = useSyncExternalStore(
    (f) => (listeners.add(f), () => listeners.delete(f)),
    () => toasts,
  );
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className="toast">{t.text}</div>
      ))}
    </div>
  );
}

// ── a part that fails to draw shows one plain line in its place; the rest of the page stays ──
export class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <State>This part could not show. Reload the page.</State> : this.props.children;
  }
}

// ── the states of a block (rule 22): loading, empty, failed. Left aligned, plain words. ──
export function State({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return (
    <p className="state">
      <span>{children}</span>
      {retry && (
        <button type="button" className="lnk" onClick={retry}>
          Try again
        </button>
      )}
    </p>
  );
}
