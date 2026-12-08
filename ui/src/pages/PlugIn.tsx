// Plug in an agent: one page, five numbered steps. Name → where it runs → rights → the token (POST /tokens, shown
// once) → the setup with the token in it → the first call (its token's last_used_at). An app that signs in with the
// Ken account (Claude, ChatGPT, on a host) needs no name, no rights and no token: it acts as the owner. Every variant
// of a step that you click sits in one cell, so nothing above what you click moves (rule 24); a platform's setup is
// at the end of the page and has its own height. The token shows as dots until you pick Show: dots of its own length,
// so the text wraps the same way either way.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { hosted, tokens } from "../api";
import { RightsTable, WEB_READ, canRead, rightsLine } from "../agents/rights";
import "../agents/plug.css";
import { Icon, copy } from "../parts";
import { hm } from "../time";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Where an agent runs: [key, label]. The label is the platform Ken keeps for the agent. */
export const PLATFORMS = [
  ["claude", "Claude Code"], ["paperclip", "Paperclip"], ["grok-bot", "Grok Bot"], ["grok-build", "Grok Build"], ["codex", "Codex"],
  ["n8n", "n8n"], ["mcp", "Any MCP / HTTP"],
] as const;
type Plat = (typeof PLATFORMS)[number][0];
/** Apps that sign in with the Ken account at the host's shared address: no token, they act as the owner. */
const SIGN_IN = [["claude-app", "Claude"], ["chatgpt", "ChatGPT"]] as const;
type Where = Plat | (typeof SIGN_IN)[number][0];

const same = (a: readonly string[], b: readonly string[]) => [...a].sort().join() === [...b].sort().join();
const PRESETS = [
  { key: "read", label: "Read only", rights: ["read"], line: "It reads every kind. It cannot propose." },
  { key: "propose", label: "Read + propose", rights: ["read", "propose"], line: "It reads every kind and proposes changes. You decide on cards." },
  { key: "write", label: "Write-only", rights: ["propose"], line: "It proposes. It reads nothing, as a bot that reads the web should." },
] as const;

// a token from POST /tokens is 43 characters (32 random bytes, base64url): the mask has the same length
const MASK = "•".repeat(43);
const MARK = "\u0000";       // where the token goes in a setup text, on screen

/** What to paste where the agent runs: [how, the text with token `t` in it]. */
export function snippet(p: Plat, url: string, t: string, name: string): [string, string] {
  switch (p) {
    case "claude":
      return ["Run this once in the agent's terminal.", `claude mcp add --transport http ken \\\n  ${url} \\\n  --header "Authorization: Bearer ${t}"`];
    case "paperclip":
      return ["Add this to the agent's MCP config. Then move the token to Paperclip's secret store.",
        `{\n  "mcpServers": {\n    "ken": {\n      "type": "http",\n      "url": "${url}",\n      "headers": {\n        "Authorization": "Bearer ${t}"\n      }\n    }\n  }\n}`];
    case "grok-bot":
      return ["In the Grok app: open the bot's connector settings. Add a remote MCP server with this URL and header.",
        `URL     ${url}\nHeader  Authorization: Bearer ${t}`];
    case "grok-build":
      return ["Run this once in a terminal.", `grok mcp add --transport http ken \\\n  ${url} \\\n  --header "Authorization: Bearer ${t}"`];
    case "codex":
      return ["Add this to ~/.codex/config.toml.", `[mcp_servers.ken]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${t}" }`];
    case "n8n":
      return ["An HTTP Request node. Put the token in an n8n credential (Header Auth).",
        `POST ${url}\nAuthorization: Bearer ${t}\nAccept: application/json, text/event-stream\n{"jsonrpc": "2.0", "id": 1, "method": "tools/call",\n "params": {"name": "tell", "arguments": {"text": "…", "source": "${name || "your-agent"}"}}}`];
    case "mcp":
      return ["Any MCP client: this URL (streamable HTTP) and a Bearer header. Plain HTTP works too: POST JSON-RPC to the same URL.",
        `curl -s ${url} \\\n  -H "Authorization: Bearer ${t}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}'`];
  }
}
const SIGN_IN_HOW: Record<(typeof SIGN_IN)[number][0], string> = {
  "claude-app": "In Claude: Settings, Connectors, Add custom connector. Paste this address, choose Connect, then sign in and Allow.",
  chatgpt: "In ChatGPT: Settings, Apps, Create. Paste this address, then sign in and Allow.",
};

/** This agent's address with a token: the host's (Ken Cloud: one for each account), else this engine's. */
const tokenUrl = () => hosted("ken-mcp-url") ?? `${location.origin}/mcp`;
/** The host's one address for every account, where an app signs in. None on a self-hosted engine: it has no sign-in.
 *  ponytail: the host's own origin + /mcp (Ken Cloud); give it its own ui.* address when a host differs. */
const signInUrl = () => {
  const own = hosted("ken-mcp-url");
  return own ? `${new URL(own).origin}/mcp` : undefined;
};

/** Every variant in one grid cell, only `on` shown: the cell is as tall as the tallest. */
function Stack({ parts, on, className = "" }: { parts: ReactNode[]; on: number; className?: string }) {
  return (
    <div className={`stk ${className}`}>
      {parts.map((p, i) => (
        <div key={i} className={i === on ? undefined : "off"} aria-hidden={i !== on} inert={i !== on}>{p}</div>
      ))}
    </div>
  );
}

/** The platform of an agent's label ("Claude Code"). A label that is not in the list gets the general setup. */
export const platOf = (label: string | null) => PLATFORMS.find((p) => p[1] === label) ?? PLATFORMS.at(-1)!;

/** A new token with Copy and Show: dots until you pick Show. `token` is null before it is made. Plug in and
 *  Replace the token (an agent's page) show it with this, and its setup with `Setup`. */
export function TokenRow({ token, show, onShow }: { token: string | null; show: boolean; onShow: (show: boolean) => void }) {
  return (
    <div className="tok">
      <code aria-label="The new token">{token && show ? token : MASK}</code>
      <button type="button" className="btn" disabled={!token} onClick={() => token && copy(token, "token")}>Copy</button>
      <button type="button" className="lnk" aria-pressed={show} disabled={!token} onClick={() => onShow(!show)}>{show ? "Hide" : "Show"}</button>
    </div>
  );
}

/** One platform's setup with the token in it (dots until Show), and Copy for the whole text. */
export function Setup({ plat, name, token, show }: { plat: Plat; name: string; token: string | null; show: boolean }) {
  const url = tokenUrl();
  const [how, text] = snippet(plat, url, MARK, name);
  return (
    <div className="snip">
      <div className="top">
        <span>{how}</span>
        <button type="button" className="btn" disabled={!token} onClick={() => token && copy(snippet(plat, url, token, name)[1], "setup")}>Copy</button>
      </div>
      <pre tabIndex={0}>{text.split(MARK).flatMap((x, i) => (i ? [<span key={i} className="tk">{token && show ? token : MASK}</span>, x] : [x]))}</pre>
    </div>
  );
}

/** The shared address of an app that signs in, with Copy. */
function SignInSetup({ app, url }: { app: (typeof SIGN_IN)[number][0]; url: string }) {
  return (
    <div className="snip">
      <div className="top">
        <span>{SIGN_IN_HOW[app]} No token needed.</span>
        <button type="button" className="btn" onClick={() => void copy(url, "address")}>Copy</button>
      </div>
      <pre tabIndex={0}>{url}</pre>
    </div>
  );
}

type StepState = "on" | "dn" | "todo" | "off";
function Step(props: { n: number; state: StepState; title: ReactNode; children: ReactNode }) {
  return (
    <li className={`pst ${props.state}`}>
      <span className="no" aria-hidden="true">{props.state === "dn" ? <Icon name="check" /> : props.n}</span>
      <div>
        <h2>{props.title}</h2>
        {props.children}
      </div>
    </li>
  );
}

export function PlugIn() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const [name, setName] = useState(params.get("name") ?? "");   // "plug it in again", from a revoked agent's page
  const [plat, setPlat] = useState<Where>("claude");
  const [rights, setRights] = useState<string[]>(["read", "propose"]);
  const [kinds, setKinds] = useState(false);
  const [made, setMade] = useState<{ token: string; id: string } | null>(null);
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const shared = signInUrl();
  const list = [...PLATFORMS.slice(0, 1), ...(shared ? SIGN_IN : []), ...PLATFORMS.slice(1)];
  const signIn = SIGN_IN.find((p) => p[0] === plat);
  const label = list.find((p) => p[0] === plat)![1];
  const preset = PRESETS.findIndex((p) => same(p.rights, rights));   // -1: kind by kind
  const warn = plat.startsWith("grok") && canRead(rights);           // a bot that reads the web, with a read right

  // the agents: a live name is taken. After the token: its last_used_at, read every 3 s until it is set
  const agents = useQuery({
    queryKey: ["tokens"], queryFn: tokens.list,
    refetchInterval: (q) => (made && !q.state.data?.find((p) => p.id === name)?.tokens.find((t) => t.id === made.id)?.last_used_at ? 3000 : false),
  });
  const first = made && agents.data?.find((p) => p.id === name)?.tokens.find((t) => t.id === made.id)?.last_used_at;

  /** What is wrong with the name, or "". */
  const check = (n: string) => !n ? "Give it a name first. Ken shows it on every change it makes."
    : !NAME.test(n) ? `Use a-z, 0-9 and "-", up to 40 characters.`
    : agents.data?.some((p) => p.id === n && !p.revoked) ? `${n} is already plugged in. Pick another name.` : "";
  const make = () => {
    const bad = check(name);
    setError(bad);
    if (bad) return input.current?.focus();
    setBusy(true);
    tokens.add({ name, rights, platform: label, new: true }).then(
      (r) => {
        setMade({ token: r.token, id: r.id });
        void qc.invalidateQueries({ queryKey: ["tokens"] });
      },
      (e: Error) => setError(e.message),
    ).finally(() => setBusy(false));
  };
  const pick = (k: Where) => {
    setPlat(k);
    if (k.startsWith("grok")) setRights(["propose"]);
  };
  const n = name || "your agent";
  const locked = made !== null;
  const top: StepState = signIn ? "off" : locked ? "dn" : "on";

  return (
    <div className="plg">
      <nav className="agbar crumb" aria-label="Where you are">
        <Link to="/agents">Agents</Link><span aria-hidden="true">/</span><span aria-current="page">Plug in an agent</span>
      </nav>
      <h1>Plug in an agent</h1>
      <p className="lead">Give it a name, say where it runs and what it may do. Then paste the setup into it. Ken shows its first call here.</p>

      <ol className="steps">
        <Step n={1} state={top} title={<label htmlFor="ag-name">Name</label>}>
          <input id="ag-name" ref={input} className="field" type="text" autoComplete="off" spellCheck={false} placeholder="For example: writer"
            value={name} maxLength={40} disabled={locked || !!signIn} aria-describedby="ag-name-h" aria-invalid={!!error && !locked}
            onChange={(e) => {
              const v = e.target.value.toLowerCase().replace(/[\s_]+/g, "-");
              setName(v);
              if (error) setError(check(v));
            }} />
          <Stack on={signIn ? 2 : error ? 1 : 0} parts={[
            <p id="ag-name-h">Ken shows this name on every change it makes.</p>,
            <p className="err" role="alert">{error}</p>,
            <p>No name: {label} signs in as you, so its changes show as yours.</p>,
          ]} />
        </Step>

        <Step n={2} state={locked ? "dn" : "on"} title={<span id="lb-plat">Where it runs</span>}>
          <div className="seg" role="group" aria-labelledby="lb-plat">
            {list.map(([k, l]) => (
              <button key={k} type="button" aria-pressed={plat === k} disabled={locked && plat !== k} onClick={() => pick(k)}>{l}</button>
            ))}
          </div>
          <Stack on={signIn ? 1 : 0} parts={[<p>It connects with a token.</p>, <p>It signs in with your Ken account. No token.</p>]} />
        </Step>

        <Step n={3} state={top} title={<span id="lb-pre">Rights</span>}>
          {signIn ? <p>It has your rights: it signs in as you.</p> : (
            <>
              <div className="seg" role="group" aria-labelledby="lb-pre">
                {PRESETS.map((p, i) => (
                  <button key={p.key} type="button" aria-pressed={preset === i} disabled={locked} onClick={() => setRights([...p.rights])}>{p.label}</button>
                ))}
              </div>
              <p>
                {preset < 0 ? `Kind by kind: ${rightsLine(rights).charAt(0).toLowerCase()}${rightsLine(rights).slice(1)}.` : PRESETS[preset]!.line}{" "}
                <button type="button" className="lnk in" aria-expanded={kinds} onClick={() => setKinds(!kinds)}>{kinds ? "Hide the kinds" : "Kind by kind"}</button>
              </p>
              {kinds && <RightsTable name={n} rights={rights} disabled={locked} onFlip={(next) => next.length && setRights(next)} />}
              {plat.startsWith("grok") && <Stack on={warn ? 1 : 0} parts={[null, <p className="warn"><Icon name="alert" />{WEB_READ}</p>]} />}
            </>
          )}
        </Step>

        <Step n={4} state={signIn || locked ? "dn" : "on"} title="Token">
          {signIn ? <p>No token: {label} signs in with your Ken account.</p> : <Stack on={locked ? 1 : 0} parts={[
            <>
              <button type="button" className="btn pri" disabled={busy || locked} onClick={make}>Make the token</button>
              <p>For {n}, with the rights above.</p>
            </>,
            <>
              <TokenRow token={made?.token ?? null} show={show} onShow={setShow} />
              <p>Shown once: Ken keeps only a fingerprint. Copy it now.</p>
            </>,
          ]} />}
        </Step>

        <Step n={5} state={first ? "dn" : signIn || locked ? "on" : "todo"} title={`${label} setup`}>
          {signIn ? <SignInSetup app={signIn[0]} url={shared!} /> : <Setup plat={plat as Plat} name={name} token={made?.token ?? null} show={show} />}
          <div className="stat" role="status">
            {signIn ? (
              <>
                <span className="ic" />
                <span>Ken does not see this sign-in here<small>{label} acts as you: its changes show as yours.</small></span>
              </>
            ) : first ? (
              <>
                <span className="ic"><Icon name="check" /></span>
                <span>Connected · {hm(first)}<small>{name} made its first call. <Link to={`/agents/${name}`}>Open {name}</Link></small></span>
              </>
            ) : made ? (
              <>
                <span className="ic"><span className="wdots" aria-hidden="true"><i /><i /><i /></span></span>
                <span>Waiting for the first call…<small>From {n}. Paste the setup, then ask it anything.</small></span>
              </>
            ) : (
              <>
                <span className="ic" />
                <span>Not connected yet<small>Make the token first. The setup fills in with it.</small></span>
              </>
            )}
          </div>
        </Step>
      </ol>
    </div>
  );
}
