// Settings on a self-hosted engine: the faces and the theme, both saved in this browser. The account, the
// subscription and the team are Ken Cloud's, later. Tokens live on Agents.
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { tokens } from "../api";
import { facesOn, setFacesOn, useFacesReady } from "../faces";
import { Face } from "../parts";
import { applyTheme } from "../Shell";
import "../screens.css";

type Theme = "system" | "light" | "dark";
const THEME_KEY = "ken-theme";

function Row(props: { title: string; line: string; children: ReactNode }) {
  return (
    <div className="r2">
      <span className="x"><b>{props.title}</b><small>{props.line}</small></span>
      {props.children}
    </div>
  );
}

export function Settings() {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem(THEME_KEY) as Theme | null) ?? "system");
  useFacesReady();                                   // draw the faces once they load
  const [on, setOn] = useState(facesOn);
  const faces = (next: boolean) => {
    setFacesOn(next);
    setOn(next);
  };
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const agents = (list.data ?? []).filter((p) => !p.revoked).slice(0, 4).map((p) => p.id);
  const pick = (t: Theme) => {
    localStorage.setItem(THEME_KEY, t);
    applyTheme(t);
    setTheme(t);
  };
  return (
    <div className="setw">
      <div className="ph"><h1>Settings</h1></div>

      <section className="sec2" aria-labelledby="h-faces">
        <h2 id="h-faces">Faces</h2>
        <p>An agent is a Thumbs face on a blue tile. A person is a hand-drawn face on a round sand disc. Ken itself is its mark.</p>
        <div className="card">
          <div className="r2 fprev" aria-label="How faces look">
            {(agents.length ? agents : ["writer", "builder"]).map((id) => (
              <span key={id} className="who"><Face actor={{ key: id, kind: "agent", name: id }} size={32} /><span>{id}</span></span>
            ))}
            <span className="vr" aria-hidden="true" />
            <span className="who"><Face actor={{ key: "you", kind: "you", name: "You" }} size={32} /><span>You</span></span>
            <span className="who"><Face actor={{ key: "ken", kind: "ken", name: "Ken" }} size={32} /><span>Ken</span></span>
          </div>
          <Row title="Show faces" line={agents.length ? "Saved in this browser." : "Saved in this browser. Sample names until you plug in an agent."}>
            <div className="seg" role="group" aria-label="Faces">
              <button type="button" aria-pressed={on} onClick={() => faces(true)}>Faces</button>
              <button type="button" aria-pressed={!on} onClick={() => faces(false)}>Initials</button>
            </div>
          </Row>
        </div>
        <small className="credit">Thumbs (DiceBear) and Notionists (Zoish): CC0 1.0, from DiceBear 9.4.2, bundled with Ken.</small>
      </section>

      <section className="sec2" aria-labelledby="h-theme">
        <h2 id="h-theme">Theme</h2>
        <div className="card">
          <Row title="Theme" line="Saved in this browser. System follows your device.">
            <div className="seg" role="group" aria-label="Theme">
              {(["system", "light", "dark"] as const).map((t) => (
                <button key={t} type="button" aria-pressed={theme === t} onClick={() => pick(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>
              ))}
            </div>
          </Row>
        </div>
      </section>

      <p className="dim more">Agents and their tokens are on <Link to="/agents">Agents</Link>.</p>
    </div>
  );
}
