// Faces: DiceBear Thumbs for agents, Notionists for people. Bundled from npm (CC0 designs, MIT code),
// never fetched from a CDN. They load in their own chunk; until then a face shows its first letter.
import { useSyncExternalStore } from "react";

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

// one blue ramp for agents, each its own lightness: [shape, eyes and mouth]. Dark mode lifts the ramp, so no
// face sinks into the ground (v10 TONE).
const TONES = {
  light: [["13285e", "ffffff"], ["2751b8", "ffffff"], ["4f76d8", "ffffff"], ["7d9beb", "1f1f1c"], ["3a5fc4", "ffffff"]],
  dark: [["c9d5f8", "18191a"], ["86a3ee", "18191a"], ["5f82dc", "ffffff"], ["4468c6", "ffffff"], ["a6baf1", "18191a"]],
};
const INK = "#2B2620"; // a person's line art: one warm ink

export function hash(s: string): number {
  let h = 7;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

// Ken's own character (an empty state): upright, eyes closed, a small smile, in the accent tone
const CALM: import("@dicebear/thumbs").Options = {
  eyes: ["variant2W12"], mouth: ["variant3"], face: ["variant3"], shapeRotation: [0], shapeOffsetX: [0], shapeOffsetY: [0],
  faceRotation: [0], faceOffsetX: [0], faceOffsetY: [0],
};

/** An agent's other look, for a picture that moves (Next steps): the same face with other eyes or mouth.
 *  read: eyes down; glad: eyes closed, a wide smile; shut: eyes closed (a blink). */
export type Mood = "read" | "glad" | "shut";
type Thumbs = import("@dicebear/thumbs").Options;
type Eyes = NonNullable<Thumbs["eyes"]>[number];
const MOODS: Record<Mood, { eyes: string; mouth?: NonNullable<Thumbs["mouth"]>[number] }> = {
  read: { eyes: "variant7" }, glad: { eyes: "variant2", mouth: "variant2" }, shut: { eyes: "variant2" },
};

/** A face as a data URI, or null while the styles load. */
export function faceUri(kind: "agent" | "person" | "ken", seed: string, mood?: Mood): string | null {
  if (!lib || !on) return null;
  const tone = dark() ? "dark" : "light";
  const key = `${kind}:${seed}:${kind === "person" ? "" : tone}:${mood ?? ""}`;
  let uri = cache.get(key);
  if (uri === undefined) {
    let svg: string;
    if (kind !== "person") {
      const [shape, eyes] = TONES[tone][kind === "ken" ? 1 : hash(seed) % TONES[tone].length]!;
      const opts: Thumbs & import("@dicebear/core").Options = {   // the face inside its seal (parts.tsx Face)
        seed, shapeColor: [shape!], eyesColor: [eyes!], mouthColor: [eyes!], backgroundColor: ["transparent"], scale: 100,
        ...(kind === "ken" ? CALM : {}),
      };
      let made = lib.createAvatar(lib.thumbs, opts);
      if (mood) {   // the same picks (the seed draws them in the same order), other eyes of the same width
        const width = String(made.toJson().extra.eyes ?? "W12").replace(/^variant\d+/, "");
        const m = MOODS[mood];
        made = lib.createAvatar(lib.thumbs, { ...opts, eyes: [`${m.eyes}${width}` as Eyes], ...(m.mouth ? { mouth: [m.mouth] } : {}) });
      }
      svg = made.toString();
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
