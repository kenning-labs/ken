// Next steps: a short carousel over the page, on the first open in this browser, and again from the account
// menu. It never blocks: Skip, Esc and a click outside close it. The first slide gives a prompt to paste into an
// agent; the other three only tell what happens next, each with a small picture that moves. Every slide sits in
// one grid cell, so the overlay keeps its size from slide to slide.
import * as Dialog from "@radix-ui/react-dialog";
import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { hosted } from "./api";
import { Face, Icon, type IconName, copy } from "./parts";
import { VISIT } from "./time";
import "./screens.css";

// ponytail: "seen" is per browser (localStorage), so a new browser or device shows the steps once more.
// Keep it on the engine when that bothers an owner.
const SEEN = "ken-next-steps";
/** True for a new person: this browser has not shown the next steps, and has no last visit (an owner from
 *  before Next steps has one). */
export const firstOpen = () => !localStorage.getItem(SEEN) && !localStorage.getItem(VISIT);

/** What the person pastes into their agent. On a host (`cloud`) the address signs in by OAuth; a self-hosted
 *  engine already has the agent that installed it, so this connects another one, with its own token. */
export function prompt(url: string, cloud: boolean): string {
  const how = cloud ? [
    `Connect yourself to Ken, my shared ledger for AI agents. It is a remote MCP server at ${url}, with OAuth sign-in (no token).`,
    `- Claude Code: run \`claude mcp add --transport http ken ${url}\`, then ask me to type /mcp and sign in.`,
    `- Codex: run \`codex mcp add ken --url ${url}\`, then \`codex mcp login ken\`.`,
    `- Cursor: add "ken": { "url": "${url}" } under mcpServers in ~/.cursor/mcp.json, then ask me to sign in.`,
    "- A chat app that cannot add servers itself (Claude, ChatGPT): tell me step by step how to add a custom connector with this address, and how to sign in.",
  ] : [
    `Connect yourself to Ken, my shared ledger for AI agents. It is an MCP server at ${url}.`,
    `You need your own token: ask me to make one in Ken's web UI (Agents, then "Plug in an agent"). Never print or repeat it.`,
    `- Claude Code: run \`claude mcp add --transport http ken ${url} --header "Authorization: Bearer <token>"\`.`,
    `- Codex: add [mcp_servers.ken] to ~/.codex/config.toml, with url = "${url}" and http_headers = { Authorization = "Bearer <token>" }.`,
    `- Cursor: add "ken": { "url": "${url}", "headers": { "Authorization": "Bearer <token>" } } under mcpServers in ~/.cursor/mcp.json.`,
    "- A chat app (Claude, ChatGPT) cannot reach this address: tell me it needs a public HTTPS address first.",
  ];
  return [...how,
    "Once Ken's tools work, call `world` and tell me in three lines what my ledger holds.",
    "If it is empty, call `hydrate` and follow its plan to set up my world.",
  ].join("\n");
}

const agent = (name: string, platform: string, size: number) => <Face actor={{ key: name, kind: "agent", name }} size={size} platform={platform} />;
const row = (icon: IconName, text: ReactNode) => <span className="nsr"><Icon name={icon} />{text}</span>;
const ledger = (rows: ReactNode) => <span className="nsl"><b><Icon name="ledger" />Your ledger</b>{rows}</span>;

// the pictures: drawn still, as the loop's key frame; the motion (app.css) runs only on the slide that shows
const READS = (
  <span className="nsm m2">
    <span className="who">{agent("writer", "Claude Code", 64)}</span>
    <span className="way">
      <span className="run rd"><i /><i /><i /></span>
      <span className="run pr"><span className="chip new"><Icon name="plus" /><span>New</span></span></span>
    </span>
    {ledger(<>
      <span className="hl" />
      {row("commitment", "Commitments")}{row("person", "People")}{row("decision", "Decisions")}{row("rule", "Rules")}
    </>)}
  </span>
);
const DECIDE = (
  <span className="nsm m3">
    <span className="nsc">
      <small>Needs you</small>
      <span className="q">Move the launch to 19 Jan?</span>
      <span className="by">{agent("writer", "Claude Code", 20)}writer</span>
      <span className="yn"><span className="y"><Icon name="check" />Yes</span><span className="n">No</span></span>
    </span>
    <span className="arr"><Icon name="arrow" /></span>
    {ledger(<>
      {row("person", "Mira, designer")}
      <span className="nsr up"><Icon name="commitment" />Launch<span className="v"><span className="o">12 Jan</span><span className="w">19 Jan</span></span></span>
      {row("rule", "No calls before 10")}
    </>)}
  </span>
);
const HUB = [["writer", "Claude Code", -150], ["coder", "Codex", -30], ["scout", "Cursor", 90]] as const;
const TIPS: [IconName, string][] = [
  ["chat", "Say “set up my world” to your agent."],
  ["plug", "Plug in a second agent. Both read one ledger."],
  ["inbox", "Answer your cards on Home, once a day."],
];
const DAY = (
  <span className="nsm m4">
    <span className="hub">
      {HUB.map(([name, , a], n) => (
        <span key={name} className="spk" style={{ "--a": `${a}deg`, "--n": n } as CSSProperties}><i /></span>
      ))}
      <span className="mid"><Face actor={{ key: "ken", kind: "ken", name: "Ken" }} size={52} /></span>
      {HUB.map(([name, platform, a], n) => (
        <span key={name} className="orb" style={{ "--a": `${a}deg`, "--n": n } as CSSProperties}><span>{agent(name, platform, 44)}</span></span>
      ))}
    </span>
    <span className="tips">
      {TIPS.map(([icon, text], n) => (
        <span key={icon} style={{ "--n": n } as CSSProperties}><Icon name={icon} />{text}</span>
      ))}
    </span>
  </span>
);

export function NextSteps({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) localStorage.setItem(SEEN, "1");
  }, [open]);

  const own = hosted("ken-mcp-url");   // a host (Ken Cloud) gives its shared OAuth address
  const text = prompt(own ?? `${location.origin}/mcp`, own !== undefined);
  const steps: { title: string; line: string; art: ReactNode }[] = [
    {
      title: "Paste this into your agent",
      line: own ? "Claude Code, Codex, Cursor, Claude or ChatGPT. It connects itself to Ken." : "It connects one more agent to this Ken. It asks you for a token.",
      art: (
        <div className="nsp">
          <div className="top">
            <span className="nsf">{agent("writer", "Claude Code", 24)}{agent("coder", "Codex", 24)}{agent("scout", "Cursor", 24)}</span>
            <span>Prompt</span>
            <button type="button" className="btn sm pri" onClick={() => copy(text, "prompt")}>Copy</button>
          </div>
          <pre tabIndex={0} aria-label="The prompt">{text}</pre>
        </div>
      ),
    },
    { title: "Your agent reads first", line: "Before it works, it reads your ledger. Then it proposes what it learned.", art: READS },
    { title: "You decide", line: "A change to your ledger waits on Home, under Needs you. Your yes makes the change.", art: DECIDE },
    { title: "Your first day", line: "Three things to try.", art: DAY },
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
            <button type="button" className="btn sm" onClick={() => (at < last ? setAt(at + 1) : close(false))}>
              {at < last ? "Next" : "Done"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
