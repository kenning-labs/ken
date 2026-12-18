// An agent's rights, as the engine keeps them (principals.py): plain `read` / `propose` cover every kind;
// `read:<kind>` / `propose:<kind>` cover one. `decide`, `inbox` and `as-owner` are the owner's kind of rights.

/** The kinds a right can name (principals.KINDS), in the Ledger's order. */
export const KINDS: { key: string; label: string }[] = [
  { key: "tasks", label: "Commitments" },
  { key: "projects", label: "Projects" },
  { key: "people", label: "People" },
  { key: "decisions", label: "Decisions" },
  { key: "preferences", label: "Rules" },
  { key: "assets", label: "Assets" },
  { key: "facts", label: "Facts" },
  { key: "events", label: "Events" },
];
export const kindLabel = (key: string) => KINDS.find((k) => k.key === key)?.label ?? key[0]!.toUpperCase() + key.slice(1);

export type Verb = "read" | "propose";

export const has = (rights: string[], verb: Verb, kind: string) => rights.includes(verb) || rights.includes(`${verb}:${kind}`);
export const canRead = (rights: string[]) => rights.some((r) => r === "read" || r.startsWith("read:"));
export const canPropose = (rights: string[]) => rights.some((r) => r === "propose" || r.startsWith("propose:"));

/** Trust, as the engine keeps it: an agent's own token is world input, so each change it proposes is a card ("asks
 *  first"). Only the `as-owner` right (a device that writes as you) sends its changes through Ken's judge as yours
 *  ("auto"). Nothing else lets an agent's change apply without your yes. */
export const trustWord = (rights: string[]) => (rights.includes("as-owner") ? "auto" : "asks first");

/** A bot that reads the web (Grok) may get a read right: the owner decides. This line says the risk. */
export const WEB_READ = "Grok reads the web. A post on the web can tell it to copy what it reads in Ken. Give it a read right only if you accept this risk.";

/** The rights with `verb` set for the kinds `on` says. Every kind on is plain `read` (or `propose`), so it also covers a
 *  kind added later. */
function withVerb(rights: string[], verb: Verb, on: (kind: string) => boolean): string[] {
  const ks = KINDS.filter((k) => on(k.key));
  const rest = rights.filter((r) => r !== verb && !r.startsWith(`${verb}:`));
  return [...rest, ...(ks.length === KINDS.length ? [verb] : ks.map((k) => `${verb}:${k.key}`))];
}

/** The rights with one switch flipped. */
export const toggle = (rights: string[], verb: Verb, kind: string) =>
  withVerb(rights, verb, (k) => has(rights, verb, k) !== (k === kind));

/** The rights with a whole column on or off. */
export const toggleAll = (rights: string[], verb: Verb, on: boolean) => withVerb(rights, verb, () => on);

function part(rights: string[], verb: Verb): string | null {
  if (rights.includes(verb)) return "all";
  const ks = KINDS.filter((k) => rights.includes(`${verb}:${k.key}`)).map((k) => k.label.toLowerCase());
  return !ks.length ? null : ks.length <= 2 ? ks.join(" and ") : `${ks.length} kinds`;
}

const EXTRA: [string, string][] = [["decide", "answers cards"], ["inbox", "uses the Inbox"]];   // as-owner: trustWord

/** "Reads all · proposes all", "Write-only · no reads", "Reads 4 kinds · proposes rules and commitments". */
export function rightsLine(rights: string[]): string {
  const r = part(rights, "read");
  const p = part(rights, "propose");
  const head = r && p ? `Reads ${r} · proposes ${p}` : r ? `Reads ${r} · no proposals` : p === "all" ? "Write-only · no reads"
    : p ? `Proposes ${p} · no reads` : "No rights";
  return [head, ...EXTRA.filter(([k]) => rights.includes(k)).map(([, w]) => w)].join(" · ");
}

/** "Reads all · proposes all · asks first": trust only for an agent that may propose. */
export const rightsTrust = (rights: string[]) => (canPropose(rights) ? `${rightsLine(rights)} · ${trustWord(rights)}` : rightsLine(rights));

/** One flip of the table: a kind, or every kind (kind null), on or off. */
export type Flip = { verb: Verb; kind: string | null; on: boolean };
/** "people", or "any kind" for a whole column. */
export const where = (f: Flip) => (f.kind ? kindLabel(f.kind).toLowerCase() : "any kind");

/** The kinds, with an ink switch for each verb. A click on Read or Propose switches the whole column. */
export function RightsTable(props: { name: string; rights: string[]; disabled?: boolean; onFlip: (next: string[], f: Flip) => void }) {
  const { rights, disabled, onFlip } = props;
  const col = (verb: Verb, label: string) => {
    const on = !KINDS.every((k) => has(rights, verb, k.key));
    return (
      <th>
        <button type="button" className="colt" disabled={disabled} aria-label={`${label}: turn every kind ${on ? "on" : "off"}`}
          onClick={() => onFlip(toggleAll(rights, verb, on), { verb, kind: null, on })}>{label}</button>
      </th>
    );
  };
  return (
    <table className="rgt" aria-label={`Rights of ${props.name}`}>
      <thead><tr><th>Kind</th>{col("read", "Read")}{col("propose", "Propose")}</tr></thead>
      <tbody>
        {KINDS.map((k) => (
          <tr key={k.key}>
            <td>{k.label}</td>
            {(["read", "propose"] as const).map((verb) => {
              const on = has(rights, verb, k.key);
              return (
                <td key={verb}>
                  <button type="button" className="sw" aria-pressed={on} disabled={disabled}
                    aria-label={`${verb === "read" ? "Read" : "Propose"} ${k.label.toLowerCase()}`}
                    onClick={() => onFlip(toggle(rights, verb, k.key), { verb, kind: k.key, on: !on })} />
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
