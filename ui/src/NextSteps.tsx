// Next steps: a short carousel over the page, on the first open in this browser, and again from the account
// menu. It never blocks: Skip, Esc and a click outside close it. The first slide gives a prompt to paste into an
// agent; the other three only tell what happens next, each with a small picture of the faces that plays twice,
// then rests. Every slide sits in one grid cell, so the overlay keeps its size from slide to slide.
import * as Dialog from "@radix-ui/react-dialog";
import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { signInUrl } from "./api";
import type { Mood } from "./faces";
import { Face, Icon, type IconName, KenCharacter, copy } from "./parts";
import { VISIT } from "./time";
import "./screens.css";

// ponytail: "seen" is per browser (localStorage), so a new browser or device shows the steps once more.
// Keep it on the engine when that bothers an owner.
const SEEN = "ken-next-steps";
/** True for a new person: this browser has not shown the next steps, and has no last visit (an owner from
 *  before Next steps has one). */
export const firstOpen = () => !localStorage.getItem(SEEN) && !localStorage.getItem(VISIT);

/** What the person pastes into their agent. On a host (`cloud`) the address signs in by OAuth. A self-hosted
 *  engine already has the agent that installed it, so this connects another one, with its own token: the
 *  config reads it from KEN_TOKEN, so it never goes through the chat. */
export function prompt(url: string, cloud: boolean): string {
  const how = cloud ? [
    `Connect yourself to Ken, my shared ledger for AI agents. It is a remote MCP server at ${url}, with OAuth sign-in (no token).`,
    `- Claude Code: run \`claude mcp add --transport http ken ${url}\`, then ask me to type /mcp and sign in.`,
    `- Codex: run \`codex mcp add ken --url ${url}\`, then \`codex mcp login ken\`.`,
    `- Cursor: add "ken": { "url": "${url}" } under mcpServers in ~/.cursor/mcp.json, then ask me to sign in.`,
    "- A chat app that cannot add servers itself (Claude, ChatGPT): tell me step by step how to add a custom connector with this address, and how to sign in.",
  ] : [
    `Connect yourself to Ken, my shared ledger for AI agents. It is an MCP server at ${url}. Its token comes from the environment variable KEN_TOKEN: never ask me for the token, never print it.`,
    `- Claude Code: run \`claude mcp add --transport http ken ${url} --header 'Authorization: Bearer \${KEN_TOKEN}'\` (single quotes).`,
    `- Codex: add [mcp_servers.ken] to ~/.codex/config.toml, with url = "${url}" and bearer_token_env_var = "KEN_TOKEN".`,
    `- Cursor: add "ken": { "url": "${url}", "headers": { "Authorization": "Bearer \${env:KEN_TOKEN}" } } under mcpServers in ~/.cursor/mcp.json.`,
    "- A chat app (Claude, ChatGPT) cannot reach this address: tell me it needs a public HTTPS address first.",
    `If KEN_TOKEN is not set, ask me to make a token in Ken's web UI (Agents, then "Plug in an agent"), set KEN_TOKEN to it in my shell, then restart you and resume this chat.`,
  ];
  return [...how,
    "Once Ken's tools work, call `world` and tell me in three lines what my ledger holds.",
    "If it is empty, call `hydrate` and follow its plan to set up my world.",
  ].join("\n");
}

const agent = (name: string, platform: string | null, size: number, mood?: Mood, slot?: number) =>
  <Face actor={{ key: name, kind: "agent", name }} size={size} platform={platform} mood={mood} slot={slot} />;
const row = (icon: IconName, text: ReactNode, cls = "") => <span className={`nsr${cls}`}><Icon name={icon} />{text}</span>;
// Ken receives: its face beside the ledger, a list with hairlines (no box)
const ken = (rows: ReactNode) => (
  <span className="rcv">
    <span className="kn"><KenCharacter size={56} /></span>
    <span className="nsl"><b>Your ledger</b>{rows}</span>
  </span>
);

// the pictures, drawn still as their last frame: what reduced motion shows, and where the motion (app.css) rests
// hydrate: the agent reads what it can reach (mail, chats, docs), then sends one batch; into an empty ledger
// the batch is one card, and it lands when the person says yes
const SETUP = (
  <span className="nsm m2">
    <span className="who">
      {agent("writer", "Claude Code", 56, "read")}
      <span className="src">{(["inbox", "chat", "asset"] as const).map((i, n) => (
        <span key={i} style={{ "--n": n } as CSSProperties}><Icon name={i} /></span>
      ))}</span>
    </span>
    <span className="way"><i /></span>
    {ken(<span className="nsrw">
      <span className="none">Empty</span>
      <span className="bt">
        {row("person", "Mira, designer")}
        {row("project", "Harbor launch")}
        <span className="ok"><Icon name="check" /></span>
      </span>
    </span>)}
  </span>
);
const DECIDE = (
  <span className="nsm m3">
    <span className="nsc">
      {agent("writer", "Claude Code", 40, "glad")}
      <span className="x">
        <small>Needs you</small>
        <span className="q">Move the launch to 19 Jan?</span>
        <span className="yes"><span className="pill">Yes</span><span className="done"><Icon name="check" />Yes</span></span>
      </span>
    </span>
    <span className="arr"><Icon name="arrow" /></span>
    {ken(<>
      {row("person", "Mira, designer")}
      <span className="nsr up"><Icon name="commitment" />Launch<span className="v"><span className="o">12 Jan</span><span className="w">19 Jan</span></span></span>
      {row("rule", "No calls before 10")}
    </>)}
  </span>
);
const HUB = [["writer", "Claude Code", -150], ["coder", "Codex", -30], ["scout", "Cursor", 90]] as const;
const TIPS: [IconName, string][] = [
  ["chat", "Tell your agent what you promised this week."],
  ["plug", "Plug in a second agent. Both read one ledger."],
  ["inbox", "Answer your cards on Home, once a day."],
];
const DAY = (
  <span className="nsm m4">
    <span className="hub">
      {HUB.map(([name, , a], n) => (
        <span key={name} className="spk" style={{ "--a": `${a}deg`, "--n": n } as CSSProperties}><i /></span>
      ))}
      <span className="mid"><KenCharacter size={56} /></span>
      {HUB.map(([name, platform, a], n) => (
        <span key={name} className="orb" style={{ "--a": `${a}deg`, "--n": n } as CSSProperties}><span>{agent(name, platform, 44, "glad")}</span></span>
      ))}
    </span>
    <span className="tips">
      {TIPS.map(([icon, text], n) => (
        <span key={icon} style={{ "--n": n } as CSSProperties}><Icon name={icon} />{text}</span>
      ))}
    </span>
  </span>
);

/** Slide 1: copy, paste, sign in; then the prompt, its sentences as text and its commands as code. */
function Paste({ cloud, text }: { cloud: boolean; text: string }) {
  const [copied, setCopied] = useState(false);
  const [over, setOver] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {   // "Scrolls" shows only when the prompt is taller than its box
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setOver(el.scrollHeight > el.clientHeight + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const lines = text.split("\n");
  const apps = cloud ? ["Claude Code", "Codex", "Cursor", "Claude", "ChatGPT"] : ["Claude Code", "Codex", "Cursor"];
  return (
    <div className="nsp">
      {/* a copy makes the faces blink and lean: that, and "Copied", is the answer */}
      <ol className={copied ? "nsst ok" : "nsst"}>
        <li>
          <b><span className="nb">1</span>Copy</b>
          <button type="button" className="btn pri cp" onClick={() => void copy(text, "prompt").then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          })}>{copied ? <><Icon name="check" />Copied</> : "Copy prompt"}</button>
        </li>
        <li>
          <b><span className="nb">2</span>Paste as the first message</b>
          <span className="apps">
            {apps.map((a, n) => <span key={a} style={{ "--n": n } as CSSProperties}>{agent(a, null, 40, "shut", n)}<small>{a}</small></span>)}
          </span>
        </li>
        <li>
          <b><span className="nb">3</span>{cloud ? "Sign in when it asks" : "Set KEN_TOKEN when it asks"}</b>
          <KenCharacter size={40} />
        </li>
      </ol>
      <div className="pbox">
        <div className="pscroll" ref={box} tabIndex={0} role="group" aria-label="The prompt">
          {lines.map((l, n) => (l.startsWith("- ") ? <code key={n}>{l}</code> : <p key={n}>{l}</p>))}
        </div>
        <small className="pfoot" style={over ? undefined : { visibility: "hidden" }}>Scrolls · {lines.length} lines</small>
      </div>
    </div>
  );
}

export function NextSteps({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) localStorage.setItem(SEEN, "1");
  }, [open]);
  // a slide that hides takes the focus with it (Copy, then an arrow key): give it back to the overlay, so the
  // keys keep working
  useEffect(() => {
    const now = document.activeElement;
    if (box.current && (!box.current.contains(now) || now?.closest(".nss.off"))) box.current.focus();
  }, [at]);

  const own = signInUrl();   // a host (Ken Cloud): the shared address where an app signs in, not the account's token address
  const text = prompt(own ?? `${location.origin}/mcp`, own !== undefined);
  const steps: { title: string; line?: string; art: ReactNode }[] = [
    {
      title: "Paste this into your agent",
      line: own ? "Paste it as the first message. Your agent sets itself up; you only sign in."
        : "Connect another agent. It needs a token from Agents, Plug in an agent.",
      art: <Paste cloud={own !== undefined} text={text} />,
    },
    { title: "Then it sets up your ledger", line: "It reads the mail, chats and docs it can reach, then proposes people and projects on a card.", art: SETUP },
    { title: "You decide", line: "A change to your ledger waits on Home, under Needs you. Your yes makes the change.", art: DECIDE },
    { title: "Your first day", art: DAY },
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
                <h3>{s.title}</h3>
                <p>{s.line}</p>
                <div className="nsa" aria-hidden={n > 0}>{s.art}</div>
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
            {/* hidden, not gone, on the first slide: Next never moves */}
            <button type="button" className="lnk" style={at === 0 ? { visibility: "hidden" } : undefined} onClick={() => setAt(at - 1)}>Back</button>
            <button type="button" className="btn" onClick={() => (at < last ? setAt(at + 1) : close(false))}>
              {at < last ? "Next" : "Done"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
