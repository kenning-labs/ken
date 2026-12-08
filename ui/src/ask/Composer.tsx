// The composer: one line that grows, Send inside it (ink when there is text). Enter sends, Shift+Enter adds a
// line. The box grows upward to 8 lines, then scrolls inside; it hangs from a 0 px sticky dock, so the messages
// keep their place. While a turn works, Send is Stop; you can type the next question meanwhile. The words live
// here, so a key draws the box only, never the thread.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Glyph } from "./elements";

const MAX_H = 8 * 23 + 24; // 8 lines (a phone's line) and the box's padding

// one row of text is the smallest height: the box's CSS padding and line set it
function grow(t: HTMLTextAreaElement) {
  t.style.height = "auto";
  const h = Math.min(t.scrollHeight, MAX_H);
  t.style.height = `${h}px`;
  t.style.overflowY = t.scrollHeight > MAX_H ? "auto" : "hidden";
  t.classList.toggle("sc", t.scrollHeight > MAX_H);
  // the band under the box, and the toasts on a narrow window, follow the box's height
  document.documentElement.style.setProperty("--cbh", `${h}px`);
}

export function Composer(p: {
  prefill: string; // the box's words until you type (?about=)
  onSend: (text: string) => Promise<boolean>; // false: not sent, so your words come back
  onStop: () => void;
  working: boolean; // a turn works: Send is Stop
  canSend: boolean;
  canStop: boolean;
  placeholder: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? p.prefill;
  const ta = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (ta.current) grow(ta.current);
  }, [value]);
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
  const send = () => {
    const text = value;
    if (p.working || !p.canSend || !text.trim()) return;
    setDraft("");
    void p.onSend(text).then((ok) => {
      if (!ok) setDraft((d) => d || text);   // not sent: your own words come back, unless you typed new ones
    });
  };
  return (
    <form className="dock" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <div className="cbox">
        <textarea ref={ta} rows={1} autoComplete="off" value={value} aria-label={p.placeholder} placeholder={p.placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            send();
          }} />
        {p.working ? (
          <button type="button" className="sendb" aria-label="Stop" disabled={!p.canStop} onClick={p.onStop}>
            <span className="sq" />
          </button>
        ) : (
          <button type="submit" className="sendb" aria-label="Send" disabled={!value.trim() || !p.canSend}>
            <Glyph name="send" />
          </button>
        )}
      </div>
    </form>
  );
}
