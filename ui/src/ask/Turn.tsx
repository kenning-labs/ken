// One turn of a thread: what you asked, then Ken's answer. An answer is a lead line, the rest of the
// words, one element (the type Jev or a rule picked), the writes Ken did, then a footer: the sources the
// element does not show and the thumbs. While the turn works: quiet dots and the tool steps so far.
import { memo, useContext } from "react";
import { Boundary, Face, Icon } from "../parts";
import { KEN } from "../home/model";
import type { Step, Turn } from "./client";
import { type ChoiceData, Element, Glyph, PeekCtx, Refs, TYPE, namesIn } from "./elements";

export interface TurnProps {
  turn: Turn;
  last: boolean; // the newest turn: its thumbs show, and a stopped or failed one has Retry
  next?: Turn; // the turn after it: for a Choice, the option you picked
  busy: boolean;
  onSend: (text: string) => void;
  onThumb: (turn: Turn, thumb: "up" | "down" | null) => void;
}

const FOLD = 600; // characters of words under the lead; more fold, and Show all opens them in the peek

// memo: a key in the box or a poll of the working turn draws only what changed (turns keep their identity)
export const TurnView = memo(function TurnView(p: TurnProps) {
  return (
    <>
      <div className="mu">{p.turn.text}</div>
      <Boundary><Answer {...p} /></Boundary>
    </>
  );
});

function Steps({ steps, writes }: { steps: Step[]; writes?: boolean }) {
  const shown = writes ? steps.filter((s) => s.write) : steps;
  if (!shown.length) return null;
  return (
    <ol className="stp" aria-label="What Ken did">
      {shown.map((s, i) => (
        <li key={i} className={s.ok === false ? "bad" : undefined}>
          {s.write && "ok" in s ? <Icon name={s.ok === false ? "alert" : "check"} /> : <span className="sd" />}
          <span>{s.write && s.text ? s.text : s.title}</span>
        </li>
      ))}
    </ol>
  );
}

function Answer({ turn, last, next, busy, onSend, onThumb }: TurnProps) {
  const { open } = useContext(PeekCtx);
  if (turn.status === "working") {
    const now = turn.steps.at(-1);
    return (
      <div className="mkn">
        <Face actor={KEN} size={32} />
        <div className="mb">
          <p className="lead wk">
            <span className="dots" role="status" aria-label="Ken is working"><i /><i /><i /></span>
            {now && <span className="wkg">{now.title}</span>}
          </p>
          <Steps steps={turn.steps.slice(0, -1)} />
        </div>
      </div>
    );
  }
  const done = turn.status === "done";
  const words = turn.more.join("\n\n");
  const fold = words.length > FOLD;
  const shown = namesIn(turn.data);
  const src = turn.sources.filter((s) => !shown.has(s.name));
  const options = turn.type === "choice" ? (turn.data as ChoiceData | null)?.options ?? [] : [];
  const picked = next && options.some((o) => o.name === next.text) ? next.text : undefined;
  return (
    <div className="mkn">
      <Face actor={KEN} size={32} />
      <div className="mb">
        {turn.lead && <p className="lead">{turn.lead}</p>}
        {turn.more.length > 0 && (
          <div className={fold ? "more fold" : "more"}>
            {turn.more.map((m, i) => <p key={i}>{m}</p>)}
          </div>
        )}
        {fold && (
          <button type="button" className="lnk mshow" aria-haspopup="dialog"
            onClick={() => open({ k: "text", kicker: "Ken's answer", title: turn.lead ?? "Answer", paras: turn.more })}>
            Show all
          </button>
        )}
        {done && <Element type={turn.type} data={turn.data} picked={picked} busy={busy || !last} onPick={onSend} />}
        <Steps steps={turn.steps} writes={done} />
        {turn.status === "failed" && (
          <p className="tst bad">
            <Icon name="alert" />
            <span>Not finished</span>
            {last && <button type="button" className="lnk in" disabled={busy} onClick={() => onSend(turn.text)}>Retry</button>}
          </p>
        )}
        {turn.status === "stopped" && last && (   // your own Stop is not an error: no alert, only Retry
          <p className="tst">
            <button type="button" className="lnk in" disabled={busy} onClick={() => onSend(turn.text)}>Retry</button>
          </p>
        )}
        {(src.length > 0 || done) && (
          <div className="afoot">
            {src.length > 0 && <span className="srcs">From <Refs refs={src} title="Sources" /></span>}
            {done && <Thumbs turn={turn} last={last} onThumb={onThumb} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** What the thumbs grade: the type, and who picked it. Shown in the tooltip, not on the answer. */
function pickLabel(turn: Turn): string {
  const type = TYPE[turn.type ?? "text"] ?? "Text";
  if (turn.type === "choice" || turn.type === "none") return `${type} · picked by a rule`;
  if (!turn.jev) return `${type} · no pick`;
  return turn.jev.pick === turn.type ? `${type} · picked by Jev` : `${type} · Jev was not sure (${TYPE[turn.jev.pick] ?? turn.jev.pick})`;
}

function Thumbs({ turn, last, onThumb }: { turn: Turn; last: boolean; onThumb: TurnProps["onThumb"] }) {
  const label = pickLabel(turn);
  return (
    <span className={last ? "thb last" : "thb"} role="group" aria-label={`${label}. Was it right?`}>
      {(["up", "down"] as const).map((v) => {
        const word = v === "up" ? "Good pick" : "Bad pick";
        return (
          <button key={v} type="button" className={v === "down" ? "tb dn" : "tb"} aria-pressed={turn.thumb === v}
            aria-label={word} title={`${label}. ${word}`} onClick={() => onThumb(turn, turn.thumb === v ? null : v)}>
            <Glyph name="thumb" />
          </button>
        );
      })}
    </span>
  );
}
