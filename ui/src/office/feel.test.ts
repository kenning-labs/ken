import { describe, expect, it } from "vitest";
import { keyDo, nextAct, spring, sprung } from "./feel";

describe("spring", () => {
  it("overshoots a little, then settles on its target, also in slow frames", () => {
    const s = sprung(0);
    let most = 0;
    for (let i = 0; i < 60; i++) most = Math.max(most, spring(s, 1, 1 / 60));
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThan(1.3);
    expect(s.x).toBeCloseTo(1, 2);
    const slow = sprung(0);
    for (let i = 0; i < 20; i++) spring(slow, 1, 0.25);
    expect(slow.x).toBeCloseTo(1, 3);
  });
});

describe("nextAct", () => {
  const seq = (...xs: number[]) => () => xs.shift() ?? 0;
  it("gives an idle body one of five actions every 8 to 20 s, and a spin only in a chair", () => {
    expect(nextAct("idle", true, seq(0, 0.7))).toEqual({ act: "spin", wait: 8 });
    expect(nextAct("idle", false, seq(1, 0.8))).toEqual({ act: "phone", wait: 20 });
    for (let r = 0; r < 1; r += 0.05) expect(nextAct("idle", false, () => r).act).not.toBe("spin");
  });
  it("gives a working body an idea half of the times, Ken his binder, and nothing to the others", () => {
    expect(nextAct("working", true, seq(0, 0.2)).act).toBe("bulb");
    expect(nextAct("working", true, seq(0, 0.8)).act).toBeNull();
    expect(nextAct("ken", false, seq(0.5)).act).toBe("file");
    expect(nextAct("dozing", true, seq(0.5))).toEqual({ act: null, wait: 14 });
  });
});

describe("keyDo", () => {
  it("opens the agents by seat, Ken by K, and zooms", () => {
    const seated = ["writer", "builder"];
    expect(keyDo("1", seated)).toEqual({ pick: "writer" });
    expect(keyDo("3", seated)).toBeNull();
    expect(keyDo("9", seated)).toBeNull();
    expect(keyDo("k", seated)).toEqual({ pick: ":ken" });
    expect(keyDo("Escape", seated)).toEqual({ close: true });
    expect(keyDo("+", seated)).toEqual({ zoom: 1.25 });
    expect(keyDo("-", seated)).toEqual({ zoom: 0.8 });
    expect(keyDo("0", seated)).toEqual({ fit: true });
    expect(keyDo("a", seated)).toBeNull();
  });
});
