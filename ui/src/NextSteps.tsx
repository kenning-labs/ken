// Next steps: a short carousel over the page, on the first open in this browser, and again from the account
// menu. It never blocks: Skip, Esc and a click outside close it. Every slide sits in one grid cell, so the
// overlay keeps its height from slide to slide.
import * as Dialog from "@radix-ui/react-dialog";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { hosted } from "./api";
import { Face, Icon, KenCharacter, copy } from "./parts";
import { VISIT } from "./time";
import "./screens.css";

// ponytail: "seen" is per browser (localStorage), so a new browser or device shows the steps once more.
// Keep it on the engine when that bothers an owner.
const SEEN = "ken-next-steps";
/** True for a new person: this browser has not shown the next steps, and has no last visit (an owner from
 *  before Next steps has one). */
export const firstOpen = () => !localStorage.getItem(SEEN) && !localStorage.getItem(VISIT);

const tile = (icon: "inbox" | "ledger", badge?: string) => (
  <span className="nst">
    <Icon name={icon} />
    {badge && <span className="badge">{badge}</span>}
  </span>
);

export function NextSteps({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const go = useNavigate();
  useEffect(() => {
    if (open) localStorage.setItem(SEEN, "1");
  }, [open]);

  const own = hosted("ken-mcp-url");   // a host (Ken Cloud) gives its shared OAuth address
  const url = own ?? `${location.origin}/mcp`;
  const steps: { title: string; line: string; art: ReactNode; act: string; to: string; more?: ReactNode }[] = [
    {
      title: "Connect your agent",
      line: own ? "Add this address to Claude, ChatGPT, Claude Code or Cursor." : "Give your agent this address and a token.",
      art: (
        <span className="nsf">
          <Face actor={{ key: "writer", kind: "agent", name: "writer" }} size={44} platform="Claude Code" />
          <Face actor={{ key: "coder", kind: "agent", name: "coder" }} size={44} platform="Codex" />
          <Face actor={{ key: "scout", kind: "agent", name: "scout" }} size={44} platform="MCP" />
        </span>
      ),
      more: (
        <div className="tok">
          <code>{url}</code>
          <button type="button" className="btn sm" onClick={() => copy(url, "address")}>Copy</button>
        </div>
      ),
      act: "Plug in an agent", to: "/agents/new",
    },
    { title: "Tell Ken one thing", line: "A commitment, a person or a rule. Ken keeps it.", art: <KenCharacter size={64} />, act: "Open Ask", to: "/ask" },
    { title: "Answer what Ken asks", line: "When Ken is not sure, it asks you on Home.", art: tile("inbox", "1"), act: "See Needs you", to: "/" },
    { title: "See your ledger", line: "What Ken holds, and who changed it.", art: tile("ledger"), act: "Open the ledger", to: "/ledger" },
  ];
  const last = steps.length - 1;

  const close = (o: boolean) => {
    if (!o) setAt(0);
    onOpenChange(o);
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight") setAt((n) => Math.min(n + 1, last));
    else if (e.key === "ArrowLeft") setAt((n) => Math.max(n - 1, 0));
  };

  return (
    <Dialog.Root open={open} onOpenChange={close}>
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content className="nsteps" aria-describedby={undefined} onKeyDown={keys}
          ref={box}
          // focus the overlay itself, not a button: no focus ring until the person uses the keyboard
          onOpenAutoFocus={(e) => (e.preventDefault(), box.current?.focus())}>
          <div className="nsh">
            <Dialog.Title>Next steps</Dialog.Title>
            <Dialog.Close className="lnk">Skip</Dialog.Close>
          </div>
          <div className="stk">
            {steps.map((s, n) => (
              <section key={s.title} className={n === at ? "nss" : "nss off"} aria-hidden={n !== at} inert={n !== at}
                role="group" aria-roledescription="slide" aria-label={`${n + 1} of ${steps.length}`}>
                <div className="nsa" aria-hidden="true">{s.art}</div>
                <h3>{s.title}</h3>
                <p>{s.line}</p>
                {s.more}
                <button type="button" className="btn pri" onClick={() => (close(false), go(s.to))}>{s.act}</button>
              </section>
            ))}
          </div>
          <p className="sr-only" aria-live="polite">{`${at + 1} of ${steps.length}: ${steps[at]!.title}`}</p>
          <div className="nsft">
            <span className="dots">
              {steps.map((s, n) => (
                <button key={s.title} type="button" aria-label={`${n + 1}: ${s.title}`} aria-current={n === at ? "step" : undefined}
                  onClick={() => setAt(n)} />
              ))}
            </span>
            <button type="button" className="btn sm" onClick={() => (at < last ? setAt(at + 1) : close(false))}>
              {at < last ? "Next" : "Done"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
