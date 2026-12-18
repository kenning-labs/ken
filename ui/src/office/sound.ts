// The Office's sounds: tiny tones that WebAudio makes on the spot (no sound files). Off until you turn them on with
// the speaker button; your choice is kept in this browser.
const KEY = "ken-office-sound";
let ctx: AudioContext | null = null, hiss: AudioBuffer | null = null;

export const sound = {
  on: (() => {
    try {
      return localStorage.getItem(KEY) === "1";
    } catch {
      return false;
    }
  })(),
};

export function setSound(on: boolean) {
  sound.on = on;
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch { /* private mode: not kept */ }
  if (on) void audio()?.resume();                        // the click is the gesture the browser needs
}

function audio(): AudioContext | null {
  try {
    ctx ??= new AudioContext();
  } catch {
    return null;
  }
  return ctx;
}

/** tick: a hover; pop: a click; ding: a card lands; whoosh: a thing flies; cheer: a yes. */
export type Sfx = "tick" | "pop" | "ding" | "whoosh" | "cheer";

export function play(k: Sfx) {
  if (!sound.on || navigator.userActivation?.hasBeenActive === false) return;   // no sound before a first click or key
  const a = audio();
  if (!a) return;
  if (a.state === "suspended") void a.resume();
  const t = a.currentTime;
  const env = (at: number, len: number, vol: number) => {
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t + at);
    g.gain.exponentialRampToValueAtTime(vol, t + at + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + at + len);
    g.connect(a.destination);
    return g;
  };
  const tone = (f0: number, f1: number, at: number, len: number, vol: number, type: OscillatorType = "sine") => {
    const o = a.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t + at);
    o.frequency.exponentialRampToValueAtTime(f1, t + at + len);
    o.connect(env(at, len, vol));
    o.start(t + at);
    o.stop(t + at + len + 0.02);
  };
  switch (k) {
    case "tick": return tone(2400, 1900, 0, 0.03, 0.03, "triangle");
    case "pop": return tone(560, 170, 0, 0.1, 0.14);
    case "ding":
      tone(1319, 1319, 0, 0.55, 0.07);
      return tone(1976, 1976, 0.004, 0.35, 0.035);
    case "cheer":
      return [1047, 1319, 1568, 2093].forEach((f, i) => tone(f, f, i * 0.07, 0.24, 0.06, "triangle"));
    case "whoosh": {                                     // a short hiss swept up through a band
      if (!hiss) {
        hiss = a.createBuffer(1, Math.floor(a.sampleRate * 0.4), a.sampleRate);
        const d = hiss.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      }
      const src = a.createBufferSource(), band = a.createBiquadFilter();
      src.buffer = hiss;
      band.type = "bandpass";
      band.Q.value = 1.4;
      band.frequency.setValueAtTime(350, t);
      band.frequency.exponentialRampToValueAtTime(2600, t + 0.35);
      src.connect(band).connect(env(0, 0.38, 0.12));
      src.start(t);
    }
  }
}
