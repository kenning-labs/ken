// Faces: DiceBear Thumbs for agents, Notionists for people. Bundled from npm (CC0 designs, MIT code),
// never fetched from a CDN. They load in their own chunk; until then a face shows its first letter.
import { useSyncExternalStore } from "react";
import { kenCharacter } from "./kenart";

type Lib = {
  createAvatar: typeof import("@dicebear/core").createAvatar;
  thumbs: typeof import("@dicebear/thumbs");
  notionists: typeof import("@dicebear/notionists");
};

let lib: Lib | null = null;
let loading = false;
const subs = new Set<() => void>();
const cache = new Map<string, string>();

function load() {
  if (loading) return;
  loading = true;
  void Promise.all([import("@dicebear/core"), import("@dicebear/thumbs"), import("@dicebear/notionists")]).then(
    ([core, thumbs, notionists]) => {
      lib = { createAvatar: core.createAvatar, thumbs, notionists };
      subs.forEach((f) => f());
    },
    () => {}, // no faces: the letters stay
  );
}

let watching = false;
/** Dark mode: the theme pinned on <html>, else the device's. The agents' tones follow it. */
function dark() {
  const t = document.documentElement.dataset.theme;
  return t ? t === "dark" : typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
}

function subscribe(f: () => void) {
  load();
  if (!watching) {                         // a theme change redraws every face in its tones
    watching = true;
    const all = () => subs.forEach((g) => g());
    new MutationObserver(all).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    if (typeof matchMedia === "function") matchMedia("(prefers-color-scheme: dark)").addEventListener("change", all);
  }
  subs.add(f);
  return () => subs.delete(f);
}

// the owner may turn faces off in Settings (saved in this browser): then every face shows its first letter
const FACES_KEY = "ken-faces";
let on = typeof localStorage === "undefined" || localStorage.getItem(FACES_KEY) !== "off";
export const facesOn = () => on;
export function setFacesOn(next: boolean) {
  on = next;
  localStorage.setItem(FACES_KEY, next ? "on" : "off");
  subs.forEach((f) => f());
}

/** "light" or "dark" once the styles are loaded (and faces are on), else "": a component that draws faces
 *  re-renders when they load and when the theme changes. */
export const useFacesReady = () => useSyncExternalStore(subscribe, () => (lib && on ? (dark() ? "dark" : "light") : ""), () => "");

// agents: five muted colours, no red (red means overdue), Ken's blue never. [shape, eyes and mouth, tint].
// Dark mode lifts the colours, so no face sinks into the ground.
export const TONES = {
  light: [["5b8a5b", "ffffff", "d8e3d8"], ["3c8588", "ffffff", "d0e2e2"], ["d6a446", "2b2620", "f5e9d3"], ["86598a", "ffffff", "e2d7e3"], ["6b7280", "ffffff", "dbdde1"]],
  dark: [["8fbf89", "14161a", "3b473b"], ["79bfc1", "14161a", "35474a"], ["e9c47c", "14161a", "524838"], ["c197c3", "14161a", "483d4a"], ["a6adb8", "14161a", "414248"]],
};
const INK = "#2B2620"; // a person's line art: one warm ink

export function hash(s: string): number {
  let h = 7;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}


/** An agent's other look, for a picture that moves (Next steps): the same face with other eyes or mouth.
 *  read: eyes down; glad: eyes closed, a wide smile; shut: eyes closed (a blink). */
export type Mood = "read" | "glad" | "shut";
type Thumbs = import("@dicebear/thumbs").Options;
type Eyes = NonNullable<Thumbs["eyes"]>[number];
const MOODS: Record<Mood, { eyes: string; mouth?: NonNullable<Thumbs["mouth"]>[number] }> = {
  read: { eyes: "variant7" }, glad: { eyes: "variant2", mouth: "variant2" }, shut: { eyes: "variant2" },
};

/** A Thumbs face as SVG text; with a mood, the same picks (the seed draws them in the same order) with other eyes of
 *  the same width. */
function thumb(l: Pick<Lib, "createAvatar" | "thumbs">, opts: Thumbs & import("@dicebear/core").Options, mood?: Mood): string {
  let made = l.createAvatar(l.thumbs, opts);
  if (mood) {
    const width = String(made.toJson().extra.eyes ?? "W12").replace(/^variant\d+/, "");
    const m = MOODS[mood];
    made = l.createAvatar(l.thumbs, { ...opts, eyes: [`${m.eyes}${width}` as Eyes], ...(m.mouth ? { mouth: [m.mouth] } : {}) });
  }
  return made.toString();
}

/** An agent's eyes and mouth alone, upright and in the middle, in one ink (hex, no #): the Office paints them on the
 *  agent's 3D body. The same seed as its face, so the same eyes and mouth. */
export async function features(seed: string, ink: string, mood?: Mood): Promise<string> {
  const [core, thumbs] = await Promise.all([import("@dicebear/core"), import("@dicebear/thumbs")]);
  const still = { shapeOffsetX: [0], shapeOffsetY: [0], shapeRotation: [0], faceOffsetX: [0], faceOffsetY: [0], faceRotation: [0] };
  return thumb({ createAvatar: core.createAvatar, thumbs }, {
    seed, shapeColor: ["transparent"], eyesColor: [ink], mouthColor: [ink], backgroundColor: ["transparent"], ...still,
  }, mood);
}

/** A face as a data URI, or null while the styles load. `slot`: an agent's colour, its place in the order
 *  agents connected; else one from its name. */
export function faceUri(kind: "agent" | "person" | "ken", seed: string, mood?: Mood, slot?: number): string | null {
  if (!lib || !on) return null;
  const tone = dark() ? "dark" : "light";
  const key = `${kind}:${seed}:${kind === "person" ? "" : tone}:${mood ?? ""}:${slot ?? ""}`;
  let uri = cache.get(key);
  if (uri === undefined) {
    let svg: string;
    if (kind === "ken") svg = kenCharacter(tone === "dark");
    else if (kind !== "person") {
      const [shape, eyes, tint] = TONES[tone][(slot ?? hash(seed)) % TONES[tone].length]!;
      const opts: Thumbs & import("@dicebear/core").Options = {   // the dome on a tint of its colour, in a circle (parts.tsx Face)
        seed, shapeColor: [shape!], eyesColor: [eyes!], mouthColor: [eyes!], backgroundColor: [tint!], scale: 100,
      };
      svg = thumb(lib, opts, mood);
    } else {
      // head and shoulders, no hands, no badge
      svg = lib.createAvatar(lib.notionists, {
        seed, backgroundColor: ["transparent"], scale: 150, translateY: 12, gestureProbability: 0, bodyIconProbability: 0,
      }).toString().replace(/#000000\b|#000\b/gi, INK);
    }
    uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    cache.set(key, uri);
  }
  return uri;
}
