// The composer: one pill with a round Send inside. Enter sends, Shift+Enter adds a line. The box grows
// upward to 8 lines, then scrolls inside; it hangs from a 0 px sticky dock, so the messages keep their
// place. While a turn works, Send is Stop; you can type the next question meanwhile.
import { useEffect, useLayoutEffect, useRef } from "react";
import { Glyph } from "./elements";

const LINE = 24;
const MAX_H = 8 * LINE + 28; // 8 lines and the box's padding

function grow(t: HTMLTextAreaElement) {
  t.style.height = "auto";
  const h = t.scrollHeight;
  t.style.height = `${Math.max(LINE + 28, Math.min(h, MAX_H))}px`;
  t.style.overflowY = h > MAX_H ? "auto" : "hidden";
  t.classList.toggle("sc", h > MAX_H);
  // toasts on a narrow window sit above the box
  document.documentElement.style.setProperty("--cbh", `${Math.min(Math.max(h, LINE + 28), MAX_H) + 2}px`);
}

export function Composer(p: {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onStop: () => void;
  working: boolean; // a turn works: Send is Stop
  canStop: boolean;
  placeholder: string;
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (ta.current) grow(ta.current);
  }, [p.value]);
  useEffect(() => {
    const t = ta.current;
    if (!t) return;
    // measure again when Inter loads and when the width changes, or a 2-line box keeps its 1-line height
    const again = () => grow(t);
    void document.fonts?.ready.then(again);
    window.addEventListener("resize", again);
    if (window.matchMedia?.("(pointer: fine)").matches) t.focus({ preventScroll: true });   // not on a phone: no keyboard pops up
    return () => window.removeEventListener("resize", again);
  }, []);
  return (
    <form className="dock" onSubmit={(e) => { e.preventDefault(); if (!p.working) p.onSend(); }}>
      <div className="cbox">
        <textarea ref={ta} rows={1} autoComplete="off" value={p.value} aria-label={p.placeholder} placeholder={p.placeholder}
          onChange={(e) => p.onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (!p.working) p.onSend();
          }} />
        {p.working ? (
          <button type="button" className="sendb" aria-label="Stop" disabled={!p.canStop} onClick={p.onStop}>
            <span className="sq" />
          </button>
        ) : (
          <button type="submit" className="sendb" aria-label="Send" disabled={!p.value.trim()}>
            <Glyph name="send" />
          </button>
        )}
      </div>
    </form>
  );
}
