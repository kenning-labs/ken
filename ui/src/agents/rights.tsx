// An agent's rights, as the engine keeps them (principals.py): plain `read` / `propose` cover every kind;
// `read:<kind>` / `propose:<kind>` cover one. `decide`, `inbox` and `as-owner` are the owner's kind of rights.
import { Fragment } from "react";
import { Icon, type IconName } from "../parts";

export const KINDS: { key: string; label: string; icon: IconName }[] = [
  { key: "tasks", label: "Commitments", icon: "commitment" },
  { key: "projects", label: "Projects", icon: "project" },
  { key: "people", label: "People", icon: "person" },
  { key: "preferences", label: "Rules", icon: "rule" },
  { key: "assets", label: "Assets", icon: "asset" },
  { key: "events", label: "Events", icon: "ledger" },
  { key: "facts", label: "Facts", icon: "pen" },
];
export const kindLabel = (key: string) => KINDS.find((k) => k.key === key)?.label ?? key[0]!.toUpperCase() + key.slice(1);

export type Verb = "read" | "propose";

export const has = (rights: string[], verb: Verb, kind: string) => rights.includes(verb) || rights.includes(`${verb}:${kind}`);
export const canRead = (rights: string[]) => rights.some((r) => r === "read" || r.startsWith("read:"));

/** A bot that reads the web (Grok) may get a read right: the owner decides. This line says the risk. */
export const WEB_READ = "Grok reads the web. A post on the web can tell it to copy what it reads in Ken. Give it a read right only if you accept this risk.";

/** The rights with one switch flipped. Every kind on is plain `read` (or `propose`), so it also covers a kind added later. */
export function toggle(rights: string[], verb: Verb, kind: string): string[] {
  const on = KINDS.filter((k) => has(rights, verb, k.key) !== (k.key === kind));
  const rest = rights.filter((r) => r !== verb && !r.startsWith(`${verb}:`));
  return [...rest, ...(on.length === KINDS.length ? [verb] : on.map((k) => `${verb}:${k.key}`))];
}

function part(rights: string[], verb: Verb): string | null {
  if (rights.includes(verb)) return "all";
  const ks = KINDS.filter((k) => rights.includes(`${verb}:${k.key}`)).map((k) => k.label.toLowerCase());
  return !ks.length ? null : ks.length <= 2 ? ks.join(" and ") : `${ks.length} kinds`;
}

const EXTRA: [string, string][] = [["decide", "answers cards"], ["as-owner", "writes as you"], ["inbox", "uses the Inbox"]];

/** "Reads all · proposes all", "Write-only · no reads", "Reads 4 kinds · proposes rules and commitments". */
export function rightsLine(rights: string[]): string {
  const r = part(rights, "read");
  const p = part(rights, "propose");
  const head = r && p ? `Reads ${r} · proposes ${p}` : r ? `Reads ${r} · no proposals` : p === "all" ? "Write-only · no reads"
    : p ? `Proposes ${p} · no reads` : "No rights";
  return [head, ...EXTRA.filter(([k]) => rights.includes(k)).map(([, w]) => w)].join(" · ");
}

/** A switch for each kind and verb. */
export function RightsGrid(props: { name: string; rights: string[]; disabled?: boolean; onToggle: (verb: Verb, kind: string) => void }) {
  const sw = (verb: Verb, k: (typeof KINDS)[number]) => (
    <span className="c">
      <button type="button" className="sw" aria-pressed={has(props.rights, verb, k.key)} disabled={props.disabled}
        aria-label={`${verb === "read" ? "Read" : "Propose"} ${k.label.toLowerCase()}`} onClick={() => props.onToggle(verb, k.key)} />
    </span>
  );
  return (
    <div className="rg card" role="group" aria-label={`Rights of ${props.name}`}>
      <span className="h">Kind</span>
      <span className="h">Read</span>
      <span className="h">Propose</span>
      {KINDS.map((k) => (
        <Fragment key={k.key}>
          <span className="k"><Icon name={k.icon} />{k.label}</span>
          {sw("read", k)}
          {sw("propose", k)}
        </Fragment>
      ))}
    </div>
  );
}
