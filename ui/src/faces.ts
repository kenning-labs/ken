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

function subscribe(f: () => void) {
  load();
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

/** True once the styles are loaded (and faces are on); a component that draws faces re-renders then. */
export const useFacesReady = () => useSyncExternalStore(subscribe, () => lib !== null && on, () => false);

// one blue ramp for agents, each its own lightness: [shape, eyes and mouth]
const TONES = [["13285e", "ffffff"], ["2751b8", "ffffff"], ["4f76d8", "ffffff"], ["7d9beb", "1f1f1c"], ["3a5fc4", "ffffff"]];
const INK = "#2B2620"; // a person's line art: one warm ink

export function hash(s: string): number {
  let h = 7;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** A face as a data URI, or null while the styles load. */
export function faceUri(kind: "agent" | "person", seed: string): string | null {
  if (!lib || !on) return null;
  const key = `${kind}:${seed}`;
  let uri = cache.get(key);
  if (uri === undefined) {
    let svg: string;
    if (kind === "agent") {
      const [shape, eyes] = TONES[hash(seed) % TONES.length]!;
      svg = lib.createAvatar(lib.thumbs, {
        seed, shapeColor: [shape!], eyesColor: [eyes!], mouthColor: [eyes!], backgroundColor: ["transparent"], scale: 90,
      }).toString();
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
