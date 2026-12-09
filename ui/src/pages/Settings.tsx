// Settings on a self-hosted engine: the faces and the theme, both saved in this browser. The account, the
// subscription and the team are Ken Cloud's, later. Tokens live on Agents. Rows on the ground, with hairlines.
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { tokens } from "../api";
import { facesOn, setFacesOn, useFacesReady } from "../faces";
import { Face } from "../parts";
import { type Theme, saveTheme, storedTheme } from "../Shell";
import "../settings.css";

function Row(props: { title: string; line: string; children: ReactNode }) {
  return (
    <div className="srow">
      <span className="x"><b>{props.title}</b><small>{props.line}</small></span>
      {props.children}
    </div>
  );
}

export function Settings() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  useFacesReady();                                   // draw the faces once they load
  const [on, setOn] = useState(facesOn);
  const faces = (next: boolean) => {
    setFacesOn(next);
    setOn(next);
  };
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const agents = (list.data ?? []).filter((p) => !p.revoked).slice(0, 4);
  const pick = (t: Theme) => {
    saveTheme(t);
    setTheme(t);
  };
  return (
    <div className="setx">
      <section aria-labelledby="h-faces">
        <h2 id="h-faces">Faces</h2>
        <p className="slead">An agent is a Thumbs face in its own colour, with a badge for where it runs. A person is a hand-drawn face on a round sand disc. Ken is the blue face with glasses.</p>
        <div className="fprev" aria-label="How faces look">
          {(agents.length ? agents : [{ id: "writer", platform: "Paperclip" }, { id: "builder", platform: "Claude Code" }]).map((p) => (
            <span key={p.id} className="who"><Face actor={{ key: p.id, kind: "agent", name: p.id }} size={28} platform={p.platform} /><span>{p.id}</span></span>
          ))}
          <span className="vr" aria-hidden="true" />
          <span className="who"><Face actor={{ key: "you", kind: "you", name: "You" }} size={28} /><span>You</span></span>
          <span className="who"><Face actor={{ key: "ken", kind: "ken", name: "Ken" }} size={28} /><span>Ken</span></span>
        </div>
        <Row title="Show faces" line={`${on ? "Faces" : "Initials"}. Saved in this browser.${agents.length ? "" : " Sample names until you plug in an agent."}`}>
          <button type="button" className="sw" aria-pressed={on} aria-label="Show faces" onClick={() => faces(!on)} />
        </Row>
        <small className="credit">Thumbs (DiceBear) and Notionists (Zoish): CC0 1.0, from DiceBear 9.4.2, bundled with Ken.</small>
      </section>

      <section aria-label="Theme">
        <Row title="Theme" line="Saved in this browser. System follows your device.">
          <div className="seg" role="group" aria-label="Theme">
            {(["system", "light", "dark"] as const).map((t) => (
              <button key={t} type="button" aria-pressed={theme === t} onClick={() => pick(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>
            ))}
          </div>
        </Row>
      </section>

      <p className="sfoot">Agents and their tokens are on <Link className="lnk in" to="/agents">Agents</Link>.</p>
    </div>
  );
}
