// Plug in an agent: name → where it runs → rights → the token (POST /tokens, shown once) → the setup with the
// token in it → the first call (its token's last_used_at). Every variant of a step sits in one cell, so a
// click never changes the page height (rule 24). The token shows as dots until you pick Show: dots of its
// own length, so the text wraps the same way either way.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { hosted, tokens } from "../api";
import { RightsTable, WEB_READ, canRead, rightsLine } from "../agents/rights";
import { Icon, Peek, copy, toast } from "../parts";
import { hm } from "../time";
import "../screens.css";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const PLATFORMS = [
  ["claude", "Claude Code"], ["paperclip", "Paperclip"], ["grok-bot", "Grok Bot"], ["grok-build", "Grok Build"], ["codex", "Codex"],
  ["n8n", "n8n"], ["mcp", "Any MCP / HTTP"],
] as const;
type Plat = (typeof PLATFORMS)[number][0];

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

/** A new token with Show and Copy: dots until you pick Show. `token` is null before it is made. Plug in and
 *  Replace the token (an agent's page) show it with this, and its setup with `Setup`. */
export function TokenRow({ token, show, onShow }: { token: string | null; show: boolean; onShow: (show: boolean) => void }) {
  return (
    <div className="tok">
      <code aria-label="The new token">{token && show ? token : MASK}</code>
      <button type="button" className="btn" aria-pressed={show} disabled={!token} onClick={() => onShow(!show)}>{show ? "Hide" : "Show"}</button>
      <button type="button" className="btn" disabled={!token} onClick={() => token && copy(token, "token")}>Copy</button>
    </div>
  );
}

/** One platform's setup with the token in it (dots until Show), and Copy for the whole text. */
export function Setup({ plat, name, token, show }: { plat: Plat; name: string; token: string | null; show: boolean }) {
  const url = hosted("ken-mcp-url") ?? `${location.origin}/mcp`;   // a host (Ken Cloud) gives its own address
  const [how, text] = snippet(plat, url, MARK, name);
  return (
    <div className="card snip">
      <div className="top">
        <b>{how}</b>
        <button type="button" className="btn" disabled={!token} onClick={() => token && copy(snippet(plat, url, token, name)[1], "setup")}>Copy</button>
      </div>
      <pre>{text.split(MARK).flatMap((x, i) => (i ? [<span key={i} className="tk">{token && show ? token : MASK}</span>, x] : [x]))}</pre>
    </div>
  );
}

function Step(props: { n: number; done: boolean; todo?: boolean; title: ReactNode; children: ReactNode }) {
  return (
    <section className={`pstep${props.done ? " ok" : props.todo ? " todo" : ""}`}>
      <span className="nb">{props.done ? <Icon name="check" /> : props.n}</span>
      <div>
        <h2>{props.title}</h2>
        {props.children}
      </div>
    </section>
  );
}

export function PlugIn() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const [name, setName] = useState(params.get("name") ?? "");   // "plug it in again", from a revoked agent's page
  const [plat, setPlat] = useState<Plat>("claude");
  const [rights, setRights] = useState<string[]>(["read", "propose"]);
  const [made, setMade] = useState<{ token: string; id: string } | null>(null);
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const label = PLATFORMS.find((p) => p[0] === plat)![1];
  const ok = NAME.test(name);
  const preset = PRESETS.findIndex((p) => same(p.rights, rights));   // -1: customized
  const warn = plat.startsWith("grok") && canRead(rights);           // a bot that reads the web, with a read right

  // the first call: the new token's last_used_at, read every 3 s until it is set
  const list = useQuery({
    queryKey: ["tokens"], queryFn: tokens.list, enabled: made !== null,
    refetchInterval: (q) => (made && !q.state.data?.find((p) => p.id === name)?.tokens.find((t) => t.id === made.id)?.last_used_at ? 3000 : false),
  });
  const first = made && list.data?.find((p) => p.id === name)?.tokens.find((t) => t.id === made.id)?.last_used_at;

  const make = () => {
    setBusy(true);
    setError("");
    tokens.add({ name, rights, platform: label, new: true }).then(
      (r) => {
        setMade({ token: r.token, id: r.id });
        void qc.invalidateQueries({ queryKey: ["tokens"] });
      },
      (e: Error) => setError(e.message),
    ).finally(() => setBusy(false));
  };

  const [peek, setPeek] = useState(false);
  const n = name || "your agent";

  return (
    <div className="plug">
      <Link className="back" to="/agents"><Icon name="go" />Agents</Link>
      <div className="ph"><h1>Plug in an agent</h1></div>

      <Step n={1} done={ok} title={<label htmlFor="ag-name">Name</label>}>
        <input id="ag-name" type="text" autoComplete="off" spellCheck={false} placeholder="For example: writer" value={name}
          disabled={made !== null} aria-describedby="ag-name-h" aria-invalid={name !== "" && !ok}
          onChange={(e) => setName(e.target.value.toLowerCase().replace(/[\s_]+/g, "-"))} />
        <Stack className="hint" on={name === "" || ok ? 0 : 1} parts={[
          <small id="ag-name-h">Ken shows this name on every change it makes.</small>,
          <small className="late">Use a-z, 0-9 and "-", up to 40 characters.</small>,
        ]} />
      </Step>

      <Step n={2} done={made !== null} title={<span id="lb-plat">Where it runs</span>}>
        <div className="seg" role="group" aria-labelledby="lb-plat">
          {PLATFORMS.map(([k, l]) => (
            <button key={k} type="button" aria-pressed={plat === k} disabled={made !== null && plat !== k}
              onClick={() => { setPlat(k); if (k.startsWith("grok")) setRights(["propose"]); }}>{l}</button>
          ))}
        </div>
      </Step>

      <Step n={3} done={made !== null} title={<span id="lb-pre">Rights</span>}>
        <div className="seg" role="group" aria-labelledby="lb-pre">
          {PRESETS.map((p, i) => (
            <button key={p.key} type="button" aria-pressed={preset === i} disabled={made !== null}
              onClick={() => setRights([...p.rights])}>{p.label}</button>
          ))}
        </div>
        <Stack on={preset < 0 ? PRESETS.length : preset} parts={[...PRESETS.map((p) => p.line), `Custom: ${rightsLine(rights)}.`].map((line, i) => (
          <small key={i}>
            {line}{" "}
            <button type="button" className="lnk in" aria-haspopup="dialog" disabled={made !== null} onClick={() => setPeek(true)}>Customize</button>
          </small>
        ))} />
        <Stack on={warn ? 1 : 0} parts={[null, <small className="late">{WEB_READ}</small>]} />
      </Step>

      <Step n={4} done={made !== null} title="Token">
        <Stack on={made ? 1 : 0} parts={[
          <>
            <div className="tok">
              <button type="button" className="btn pri" disabled={!ok || busy} onClick={make}>Make the token</button>
            </div>
            <small className={error ? "late" : undefined} role={error ? "alert" : undefined}>
              {error || (ok ? `For ${name}, with the rights above.` : "Give it a name first.")}
            </small>
          </>,
          <>
            <TokenRow token={made?.token ?? null} show={show} onShow={setShow} />
            <small>Shown once: Ken keeps only a fingerprint. Copy it now.</small>
          </>,
        ]} />
      </Step>

      <Step n={5} done={!!first} todo={!made} title={`${label} setup`}>
        <Stack className="snips" on={PLATFORMS.findIndex((p) => p[0] === plat)}
          parts={PLATFORMS.map(([k]) => <Setup plat={k} name={name} token={made?.token ?? null} show={show} />)} />
        <div className={first ? "live ok" : "live"} role="status">
          {first ? (
            <>
              <span className="l1"><Icon name="check" />Connected · {hm(first)}</span>
              <span className="l2">{name} made its first call. <Link to={`/agents/${name}`}>Open {name}</Link></span>
            </>
          ) : made ? (
            <>
              <span className="l1"><span className="dots" aria-hidden="true"><i /><i /><i /></span>Waiting for the first call…</span>
              <span className="l2">From {n}. Paste the setup, then ask it anything.</span>
            </>
          ) : (
            <>
              <span className="l1">Not connected yet</span>
              <span className="l2">Make the token first. The setup fills in with it.</span>
            </>
          )}
        </div>
      </Step>

      <Peek open={peek} onOpenChange={setPeek} kicker="Rights" title={`What ${n} may do`}
        footer={<button type="button" className="btn" onClick={() => setPeek(false)}>Done</button>}>
        <p className="note">Read lets it see a kind. Propose lets it suggest a change; you answer each one on a card.</p>
        <RightsTable name={n} rights={rights} onFlip={(next) => (next.length ? setRights(next) : toast("Keep at least one right on."))} />
        <p className="note dim">{rightsLine(rights)}.</p>
      </Peek>
    </div>
  );
}
