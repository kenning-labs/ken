// Add a kind, or edit one you or an agent defined: your own edit, in the peek, saved at once with no card (an
// agent's kind is a card on Home). A built-in kind has no form. The engine checks the definition and says why
// it refuses one; the reason shows above Save.
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { Icon, Peek, toast } from "../parts";
import { type DefinedKind, type Field, type World, definedKinds, keyOf, kindOf, ledger } from "./data";
import { Buttons } from "./Entry";

const TYPES: Field["type"][] = ["text", "url", "date", "enum", "ref"];
// the built-in kinds a ref may point to (kinds.py REF_BUILT_IN), as the Ledger names them
const BUILT_IN = ["people", "projects", "decisions", "rules", "assets", "facts"];

interface Row { id: number; name: string; type: Field["type"]; required: boolean; values: string; to: string }
let rowId = 0;
const row = (name = "", f?: Field): Row =>
  ({ id: ++rowId, name, type: f?.type ?? "text", required: !!f?.required, values: f?.values?.join(", ") ?? "", to: f?.to ?? "" });

export function KindForm({ edit, world, onClose }: { edit?: DefinedKind; world?: World; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState(edit?.one ?? "");
  const [plural, setPlural] = useState(edit?.kind ?? "");      // "": filled from the name
  const [desc, setDesc] = useState(edit?.description ?? "");
  const [rows, setRows] = useState<Row[]>(() => (edit ? Object.entries(edit.fields).map(([f, s]) => row(f, s)) : [row()]));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const one = keyOf(name);
  const ns = keyOf(plural) || (one ? `${one}s` : "");
  const targets = [...BUILT_IN.map((s) => kindOf(s)!), ...definedKinds(world)];
  const set = (id: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const save = () => {
    const named = rows.filter((r) => keyOf(r.name));
    const keys = named.map((r) => keyOf(r.name));
    const twin = keys.find((k, i) => keys.indexOf(k) !== i);
    if (twin) return setErr(`Two fields are called ${twin}.`);    // one would replace the other
    const fields = Object.fromEntries(named.map((r): [string, Field] => [keyOf(r.name), {
      type: r.type,
      ...(r.required ? { required: true } : {}),
      ...(r.type === "enum" ? { values: r.values.split(",").map((v) => v.trim()).filter(Boolean) } : {}),
      ...(r.type === "ref" ? { to: r.to } : {}),
    }]));
    setBusy(true);
    setErr("");
    ledger.saveKind(ns, { one, description: desc.trim(), fields, ...(edit ? {} : { new: true as const }) })
      .then(async (r) => {
        if (r.outcome === "queued") {
          toast("Ken saves it when its engine runs.");
          return onClose();
        }
        toast(r.outcome === "collapsed" ? "Nothing changed." : `Saved the kind ${one.replaceAll("_", " ")}.`);
        await qc.invalidateQueries({ queryKey: ["world"] });       // the switcher has the kind before the page goes to it
        onClose();
        void navigate(`/ledger/${ns}`);
      })
      .catch((e: Error) => setErr(`Ken did not take it: ${e.message}`))
      .finally(() => setBusy(false));
  };

  return (
    <Peek open onOpenChange={(o) => !o && onClose()} kicker={edit ? kindOf(edit.kind, world)?.label : "Ledger"}
      title={edit ? "Edit kind" : "Add a kind"}>
      <div className="kf2">
        <label className="fld">Name<input className="field" value={name} disabled={!!edit} placeholder="idea"
          onChange={(e) => setName(e.target.value)} /></label>
        <label className="fld">Plural<input className="field" value={plural || ns} disabled={!!edit} placeholder="ideas"
          onChange={(e) => setPlural(e.target.value)} /></label>
      </div>
      <label className="fld">What it is<input className="field" value={desc} maxLength={500} placeholder="One sentence"
        onChange={(e) => setDesc(e.target.value)} /></label>
      <h3>Fields</h3>
      <ol className="kfl">
        {rows.map((r, i) => {
          const n = `Field ${i + 1}`;
          return (
            <li key={r.id}>
              <input className="field" aria-label={`${n} name`} placeholder="Field name" value={r.name}
                onChange={(e) => set(r.id, { name: e.target.value })} />
              <span className="sel">
                <select aria-label={`${n} type`} value={r.type} onChange={(e) => set(r.id, { type: e.target.value as Field["type"] })}>
                  {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </span>
              <button type="button" className="ib" aria-label={`Remove ${n.toLowerCase()}`}
                onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}><Icon name="x" /></button>
              <div className="w">
                {r.type === "enum" && (
                  <input className="field" aria-label={`${n} values`} placeholder="Values: new, used, dropped" value={r.values}
                    onChange={(e) => set(r.id, { values: e.target.value })} />
                )}
                {r.type === "ref" && (
                  <span className="sel">
                    <select aria-label={`${n} points to`} value={r.to} onChange={(e) => set(r.id, { to: e.target.value })}>
                      <option value="" disabled>Points to…</option>
                      {targets.map((k) => <option key={k.ns} value={k.ns}>{k.label}</option>)}
                    </select>
                  </span>
                )}
                <label className="tick"><input type="checkbox" checked={r.required}
                  onChange={(e) => set(r.id, { required: e.target.checked })} />Required</label>
              </div>
            </li>
          );
        })}
      </ol>
      <button type="button" className="lnk kadd" disabled={rows.length >= 20} onClick={() => setRows((rs) => [...rs, row()])}>
        <Icon name="plus" />Add a field
      </button>
      <Buttons busy={busy} ok={!!one && !!ns} err={err} onSave={save} onCancel={onClose} />
    </Peek>
  );
}
