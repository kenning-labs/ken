// The Office's game feel, the parts that are only numbers: a spring, the next small thing a body does on its own, and
// what a key does. scene.ts and pages/Office.tsx use them; feel.test.ts checks them.
import type { Doing } from "./model";

/** A value that springs to its target: x, and its velocity v. */
export interface Spring { x: number; v: number }
export const sprung = (x = 0): Spring => ({ x, v: 0 });

/** Moves `s` toward `to` for dt seconds (stiffness k, damping d), in steps of 1/120 s, so a slow frame stays stable. */
export function spring(s: Spring, to: number, dt: number, k = 300, d = 16): number {
  const n = Math.max(1, Math.ceil(dt * 120)), h = dt / n;
  for (let i = 0; i < n; i++) {
    s.v += (k * (to - s.x) - d * s.v) * h;
    s.x += s.v * h;
  }
  return s.x;
}

/** A short action of a body. Its own: stretch, look, sip, spin, phone (idle), bulb (working, an idea), file (Ken). On an
 *  event: hi (selected), startle (a dozing body clicked), wave, cheer, shrug, catch. */
export type Act = "hi" | "startle" | "stretch" | "look" | "sip" | "spin" | "phone" | "bulb" | "file" | "wave" | "cheer" | "shrug" | "catch";
const IDLE: Act[] = ["stretch", "look", "sip", "spin", "phone"];

/** What a body does now on its own, and the seconds to the next time it may: an idle body does one of five every 8 to
 *  20 s (a spin only in a chair), a working body gets an idea half of the times, Ken files a binder. `r`: Math.random. */
export function nextAct(who: Doing | "ken", sit: boolean, r: () => number): { act: Act | null; wait: number } {
  const wait = 8 + r() * 12;
  if (who === "ken") return { act: "file", wait: wait + 4 };
  if (who === "working") return { act: r() < 0.5 ? "bulb" : null, wait };
  if (who !== "idle") return { act: null, wait };
  const acts = sit ? IDLE : IDLE.filter((a) => a !== "spin");
  return { act: acts[Math.floor(r() * acts.length)]!, wait };
}

/** What a key does: 1 to 8 open the agents in seat order (`seated`), K opens Ken, Esc closes the panel, + and − zoom,
 *  0 shows the whole room. */
export type KeyDo = { pick: string } | { close: true } | { zoom: number } | { fit: true };
export function keyDo(key: string, seated: string[]): KeyDo | null {
  if (/^[1-8]$/.test(key)) {
    const k = seated[Number(key) - 1];
    return k ? { pick: k } : null;
  }
  switch (key) {
    case "k": case "K": return { pick: ":ken" };
    case "Escape": return { close: true };
    case "+": case "=": return { zoom: 1.25 };
    case "-": case "_": case "−": return { zoom: 0.8 };
    case "0": return { fit: true };
    default: return null;
  }
}
