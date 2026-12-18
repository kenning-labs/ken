// The Office in 3D (three.js): a diorama of the office, drawn in Blender once (backplate.webp, behind the canvas), and on
// it, live: a corner for each agent in the office, Ken at his archive, and each agent's body where model.ts puts it. The
// body shows what it does: busy in its corner (working), still (idle), asleep (dozing), standing at the counter with a
// card (waiting for you), or gone with its chair turned out (away). The camera is Blender's, fixed; the view shows the
// whole room, and zooms in up to 2x (the wheel, a pinch, the buttons) and pans by a drag. A file that is not there gets
// a plain stand-in, so the page still works.
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { DecalGeometry } from "three/addons/geometries/DecalGeometry.js";
import { type GLTF, GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { TONES, features } from "../faces";
import { SMILE } from "../kenart";
import { type Act, type Spring, nextAct, spring, sprung } from "./feel";
import { type Agent, type Office, type Seat, type View, ZOOM, frame as framing } from "./model";
import { play } from "./sound";

type V3 = [number, number, number];
/** A spot for one agent: `pos` and `rot_y` place its corner (rot_y 0 faces +z); `seat` is where its body's base is
 *  in the corner, `seat_rot_y` its yaw there; `exit` the floor point on the walk between the corner and the counter. */
export interface Spot extends Seat {
  pos: V3; rot_y: number; pose: "sit" | "stand" | "armchair"; seat: V3; seat_rot_y: number; exit: V3; sign: V3; rug: { pos: V3; r: number };
}
/** public/office/layout.json, written with the Blender scene: glTF space (y up, metres). The camera's frustum edges
 *  are the edges of the backplate image. waiting: the spots at the counter, the first one first. */
export interface Layout {
  image: { w: number; h: number; file: string };
  camera: { pos: V3; quat: [number, number, number, number]; left: number; right: number; top: number; bottom: number; near: number; far: number };
  key: { dir: V3; strength: number; color_linear: V3 };
  tone: { exposure: number };
  scale: number;
  ken: { pos: V3; rot_y: number };
  spots: Spot[];
  waiting: V3[];
  waiting_rot_y: number[];
  tray: V3;
  counter: { center: V3; dais_r: number; dais_h: number };
  remote_screen: { pos: V3; w: number; h: number };
}
export const ART = `${import.meta.env.BASE_URL}office/`;

const V = THREE.Vector3;
const KEN = "#2751B8";
const KEN_ENV = 0.55;   // Ken stands in the archive's alcove, which keeps some of the room's light off him
const INK = "14161a";
const KINDS = ["creator", "coder", "notes", "desk"] as const;
const tone = (slot: number) => TONES.dark[slot % TONES.dark.length]!;   // the pastel bodies of the approved render
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (x: number, m: number) => Math.max(-m, Math.min(m, x));
const inside = (o: THREE.Object3D, name: string) => {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p.name === name) return true;
  return false;
};
// Ken's face: pupils and the smile; the glasses are a part of the 3D body. Shut: no pupils (a blink).
const kenFace = (pupils: boolean) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="translate(29 33)">${
  pupils ? `<g fill="#${INK}"><circle cx="11" cy="12.4" r="2.6"/><circle cx="31.4" cy="12" r="2.4"/></g>` : ""
}<g transform="translate(5.5 23.3) scale(1.1)"><path d="${SMILE}" fill="#${INK}"/></g></g></svg>`;

type Face = "base" | "read" | "glad" | "shut";
interface Body { root: THREE.Object3D; face: THREE.BufferGeometry; top: number; width: number }
/** A body. held: the card it brings to the counter; hand: the things of its small actions (a mug, a phone; Ken's
 *  binder), shown only while it uses them. */
interface Mascot {
  g: THREE.Group; inner: THREE.Group; held: THREE.Object3D | null; shadow: THREE.Mesh;
  faces: Record<Face, THREE.Texture>; fmat: THREE.MeshStandardMaterial; hand: Partial<Record<"mug" | "phone" | "binder", THREE.Object3D>>;
  own: THREE.Material[];                                 // its own materials (not the card's or the hand's): a fade
}
/** A body in the room. sq: its squash (a hover, a press), grow: its size (1, more under the pointer), look: its turn
 *  to the pointer, act: what it does now, from `t` seconds. */
interface Live {
  a: Agent; m: Mascot; route: THREE.Vector3[]; from: THREE.Vector3; place: string; yaw: number; floor: number; blink: number; phase: number;
  sq: Spring; grow: Spring; look: number; act: { k: Act; t: number } | null;
  /** next: when it may do something on its own; twist: the turn its action asks for; gaze: a point it turns to till
   *  `until`; mark: the bubble over its head, and its size */
  next: number; twist: number; gaze: { at: THREE.Vector3; until: number } | null; mark: THREE.Sprite | null; markS: Spring;
  /** hold: it waits till then before it walks; handed: its card was answered; bang: its "!" shows from then; out: the
   *  point where it fades, walking out (paused) or in (back) */
  hold: number; handed: boolean; bang: number; out: THREE.Vector3 | null; going: "out" | "in" | null;
}
const life = (a: Agent, m: Mascot, at: THREE.Vector3, yaw: number, floor: number): Live => ({
  a, m, route: [], from: at.clone(), place: "", yaw, floor, blink: 2 + Math.random() * 3, phase: Math.random() * 10,
  sq: sprung(), grow: sprung(1), look: 0, act: null, next: 2 + Math.random() * 10, twist: 0, gaze: null, mark: null, markS: sprung(),
  hold: 0, handed: false, bang: 0, out: null, going: null,
});
/** How long each action takes, in seconds. */
const LEN: Record<Act, number> = { hi: 0.55, startle: 1.3, stretch: 1.6, look: 2.4, sip: 2, spin: 1.1, phone: 2.6, bulb: 2.2,
  file: 4, wave: 1.4, cheer: 1, shrug: 1, catch: 0.6 };

/** zoomBy: zoom in (> 1) or out (< 1) about the middle; fit: the whole room again; select: the ring under the body of
 *  the open panel (an agent's name, ":ken", or null), and its hi; answered: you answered a card of `who` (yes: the card
 *  goes to Ken's shelf and it cheers; no: the card falls and it shrugs); gave: a paper plane takes it a commitment. */
export interface Scene {
  set(o: Office): void; zoomBy(f: number): void; fit(): void; select(k: string | null): void; answered(who: string, yes: boolean): void;
  gave(who: string): void; dispose(): void;
}

/** Draws the office into `host` and places each name in `labels` (by its data-k: an agent's name, ":tray" or ":remote")
 *  over what it names. `pick` gets the key of what a click hit (also ":ken"). Rejects when the browser cannot draw WebGL. */
export async function mount(host: HTMLElement, labels: HTMLElement, layout: Layout, pick: (key: string) => void): Promise<Scene> {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });   // clear: the backplate shows through
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.AgXToneMapping;   // the bodies, as Blender drew them; the baked corners are not tone mapped
  renderer.toneMappingExposure = layout.tone.exposure;
  const gltf = new GLTFLoader();
  const load = (file: string) => gltf.loadAsync(ART + file).catch((): GLTF | null => null);
  const [plate, depth, body, props, env, ...corners] = await Promise.all([
    image(ART + layout.image.file), load("depth.glb"), load("mascot.glb"), load("props.glb"), environment(renderer),
    ...KINDS.map((k) => load(`corner_${k}.glb`)),
  ]);

  const scene = new THREE.Scene();
  scene.environment = env;
  const key = new THREE.DirectionalLight(new THREE.Color().setRGB(...layout.key.color_linear, THREE.LinearSRGBColorSpace), layout.key.strength);
  key.position.fromArray(layout.key.dir).multiplyScalar(20);   // its target: the origin
  scene.add(key);
  const textures: THREE.Texture[] = [];
  const S = layout.scale, W = layout.image.w, H = layout.image.h;
  const spots = new Map(layout.spots.map((s) => [s.id, s]));

  // ── the room: the backplate behind the canvas, and its shapes drawn into the depth only, so they hide what is
  //    behind them; a plain room when the backplate is not there ──
  if (plate) host.style.backgroundImage = `url("${ART}${layout.image.file}")`;
  const room = plate && depth ? depth.scene : !plate ? standInRoom(layout) : new THREE.Group();
  if (plate && depth) {
    const hidden = new THREE.MeshBasicMaterial({ colorWrite: false });
    room.traverse((o) => {
      if (!(o instanceof THREE.Mesh) || o.name === "remote_screen") return;
      (o.material as THREE.Material).dispose();
      o.material = hidden;
      o.renderOrder = -1;
    });
  }
  scene.add(room);

  // ── the corners: one for each agent in the office, its light baked in (so not tone mapped), and its rug ──
  const cornerTpl = new Map(KINDS.map((k, i) => {
    const c = corners[i];
    c?.scene.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const m = o.material as THREE.Material;
      m.toneMapped = false;
      if (!inside(o, "shadow")) return;
      Object.assign(m, { transparent: true, depthWrite: false });
      o.renderOrder = 2;
    });
    return [k, c?.scene ?? null];
  }));
  const rugTex = canvasTexture(128, 128, (x) => {   // a flat disc with a soft rim, as in the Blender render
    const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, "rgba(255,255,255,0.42)");
    g.addColorStop(0.93, "rgba(255,255,255,0.42)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    x.fillStyle = g;
    x.fillRect(0, 0, 128, 128);
  });
  interface Placed { g: THREE.Group; chair: THREE.Object3D | null; rug: THREE.MeshBasicMaterial }
  const placed = new Map<string, Placed>();
  function corner(s: Spot): Placed {
    const g = new THREE.Group(), tpl = cornerTpl.get(s.kind);
    const c = tpl ? tpl.clone(true) : standInCorner(s);
    c.position.fromArray(s.pos);
    c.rotation.y = s.rot_y;
    const rug = new THREE.MeshBasicMaterial({ map: rugTex, transparent: true, depthWrite: false, toneMapped: false });   // its colour: set()
    const disc = new THREE.Mesh(new THREE.CircleGeometry(s.rug.r, 48), rug);
    disc.rotation.x = -Math.PI / 2;
    disc.position.fromArray(s.rug.pos);
    disc.renderOrder = 1;
    g.add(disc, c);
    const chair = c.getObjectByName("chair") ?? null;
    if (chair) chair.userData.y0 = chair.rotation.y;
    return { g, chair, rug };
  }

  // ── the props: a stand-in for each one props.glb does not hold ──
  const prop = (name: string, standIn: () => THREE.Object3D) => {
    const node = props?.scene.getObjectByName(name);
    const t = node ? node.clone(true) : standIn();
    t.position.set(0, 0, 0);
    return t;
  };
  const zzzTpl = prop("zzz", () => {
    const g = new THREE.Group();
    [0.15, 0.115, 0.09].forEach((s, i) => {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: letter("z"), color: `#${INK}`, toneMapped: false }));
      sp.scale.setScalar(s);
      sp.position.set(i * 0.1, i * 0.14, 0);
      g.add(sp);
    });
    return g;
  });
  const awayTpl = prop("away_sign", () => tent("AWAY"));
  const cardTpl = prop("card", () => new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.004, 0.18),
    new THREE.MeshStandardMaterial({ color: "#efe8d8", roughness: 0.8 })));
  const cardH = new THREE.Box3().setFromObject(cardTpl).getSize(new V()).y;
  const signs = new THREE.Group(), tray = new THREE.Group();
  tray.position.fromArray(layout.tray);
  tray.userData.key = ":tray";
  scene.add(signs, tray);

  // ── the bodies: one mascot, tinted for each agent, its face painted on ──
  const tpl = template(body);
  const blobTex = canvasTexture(128, 128, (x) => {
    const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, "rgba(60,45,30,0.45)");
    g.addColorStop(1, "rgba(60,45,30,0)");
    x.fillStyle = g;
    x.fillRect(0, 0, 128, 128);
  });
  const faceSets = new Map<string, Record<Face, THREE.Texture>>();
  const facesOf = (name: string, svg: (mood?: "read" | "glad" | "shut") => Promise<string>) => {
    let set = faceSets.get(name);
    if (!set) {
      set = { base: faceTexture(svg()), read: faceTexture(svg("read")), glad: faceTexture(svg("glad")), shut: faceTexture(svg("shut")) };
      faceSets.set(name, set);
    }
    return set;
  };
  // the things of the small actions, in a body's own space (its base at 0, its top at tpl.top)
  const handTpl = (() => {
    const T = tpl.top, Wd = tpl.width, thing = (geo: THREE.BufferGeometry, color: string, at: V3, rx = 0) => {
      const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.6 }));
      m.position.set(at[0], at[1], at[2]);
      m.rotation.x = rx;
      return m;
    };
    return {
      mug: thing(new THREE.CylinderGeometry(0.075, 0.065, 0.15, 20), "#c8775a", [0.28 * Wd, 0.36 * T, 0.5 * Wd]),
      phone: thing(new THREE.BoxGeometry(0.12, 0.2, 0.02), "#26292f", [0, 0.4 * T, 0.6 * Wd], -0.6),
      binder: thing(new THREE.BoxGeometry(0.3, 0.36, 0.07), "#27406f", [0, 0.42 * T, 0.62 * Wd], -0.3),
    };
  })();
  function mascot(color: string, faces: Record<Face, THREE.Texture>, key: string, ken = false): Mascot {
    const g = new THREE.Group(), inner = new THREE.Group(), clone = tpl.root.clone(true);
    clone.traverse((o) => {
      if (inside(o, "glasses")) o.visible = ken;
      else if (o instanceof THREE.Mesh) {
        o.material = (o.material as THREE.MeshStandardMaterial).clone();
        (o.material as THREE.MeshStandardMaterial).color.set(color);
      }
      o.userData.key = key;
    });
    const fmat = new THREE.MeshStandardMaterial({ map: faces.base, transparent: true, depthWrite: false, polygonOffset: true,
      polygonOffsetFactor: -4, roughness: 0.5 });
    const face = new THREE.Mesh(tpl.face, fmat);
    face.userData.key = key;
    // the card it brings to the counter, held up in front, its face to us
    const held = ken ? null : cardTpl.clone(true);
    if (held) {
      held.scale.setScalar(2.2);
      held.position.set(0, 0.42 * tpl.top, 0.58 * tpl.width);
      held.visible = false;
      held.rotation.x = Math.PI / 2 - 0.3;
      held.traverse((o) => (o.userData.key = key));
    }
    const hand = ken ? { binder: handTpl.binder.clone() } : { mug: handTpl.mug.clone(), phone: handTpl.phone.clone() };
    for (const o of Object.values(hand)) o.visible = false;
    inner.add(clone, face, ...(held ? [held] : []), ...Object.values(hand));
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(tpl.width * 1.25, tpl.width * 1.25),
      new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, toneMapped: false }));
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.004;
    shadow.renderOrder = 3;
    g.add(inner, shadow);
    g.scale.setScalar(S);
    const own: THREE.Material[] = [];
    clone.traverse((o) => o instanceof THREE.Mesh && own.push(o.material as THREE.Material));
    own.push(fmat, shadow.material);
    return { g, inner, held, shadow, faces, fmat, hand, own };
  }

  const ken = mascot(KEN, facesOf(" ken", (mood) => Promise.resolve(kenFace(mood !== "shut"))), ":ken", true);
  ken.g.traverse((o) => {
    if (o instanceof THREE.Mesh) Object.assign(o.material, { envMap: env, envMapIntensity: KEN_ENV });   // own envMap: its intensity counts
  });
  ken.g.position.fromArray(layout.ken.pos);
  ken.g.rotation.y = layout.ken.rot_y;
  scene.add(ken.g);

  // ── the screen on the wall: the agents past the office's spots, on a call; off when there are none ──
  const screenNode = room.getObjectByName("remote_screen");
  const screen = screenNode instanceof THREE.Mesh ? screenNode : screenNode?.getObjectByProperty("isMesh", true) as THREE.Mesh | undefined;
  const call = document.createElement("canvas");
  call.width = 1024;
  call.height = 576;
  const callTex = new THREE.CanvasTexture(call);
  callTex.colorSpace = THREE.SRGBColorSpace;
  callTex.flipY = false;                                   // glTF's UVs: v runs down
  textures.push(callTex);
  if (screen) {
    (screen.material as THREE.Material).dispose();
    screen.material = new THREE.MeshBasicMaterial({ map: callTex, toneMapped: false });
    screen.userData.key = ":remote";
    screen.visible = false;
  }
  const callFaces = new Map<string, HTMLImageElement>();   // by name and mood
  const CALL_MOOD: Partial<Record<Agent["doing"], "glad" | "shut">> = { working: "glad", dozing: "shut" };
  const callKey = (a: Agent) => `${a.name}:${CALL_MOOD[a.doing] ?? ""}`;
  let remote: Agent[] = [];
  function drawCall() {
    const x = call.getContext("2d")!, W = call.width, H = call.height, gap = 14;
    x.fillStyle = "#151820";
    x.fillRect(0, 0, W, H);
    const n = Math.max(6, remote.length), cols = Math.ceil(Math.sqrt(n * 1.5)), rows = Math.ceil(n / cols);   // 6: 3 by 2
    const tw = (W - gap * (cols + 1)) / cols, th = (H - gap * (rows + 1)) / rows;
    for (let i = 0; i < cols * rows; i++) {
      const tx = gap + (i % cols) * (tw + gap), ty = gap + Math.floor(i / cols) * (th + gap), a = remote[i];
      x.globalAlpha = a?.doing === "away" ? 0.45 : 1;
      x.fillStyle = a ? "#ece6dc" : "#2a2f3a";
      x.fillRect(tx, ty, tw, th);
      if (!a) continue;
      const [shape] = tone(a.slot), r = Math.min(tw, th) * 0.32, cx = tx + tw / 2, cy = ty + th * 0.48;
      x.fillStyle = `#${shape}`;
      x.beginPath();
      x.arc(cx, cy, r, Math.PI, 0);
      x.lineTo(cx + r, ty + th);
      x.lineTo(cx - r, ty + th);
      x.fill();
      const img = callFaces.get(callKey(a));
      if (img?.complete) x.drawImage(img, 120, 128, 160, 160, cx - r * 0.75, cy - r * 0.55, r * 1.5, r * 1.5);
      x.fillStyle = "#1f1f1c";
      x.font = `500 ${Math.round(th * 0.09)}px "Inter Variable", system-ui, sans-serif`;
      x.fillText(a.name, tx + 10, ty + th * 0.12);
    }
    x.globalAlpha = 1;
    callTex.needsUpdate = true;
  }

  // ── the camera: Blender's, fixed; the view is a rectangle of the backplate, in its pixels ──
  const C = layout.camera;
  const camera = new THREE.OrthographicCamera(C.left, C.right, C.top, C.bottom, C.near, C.far);
  camera.position.fromArray(C.pos);
  camera.quaternion.fromArray(C.quat);
  camera.updateMatrixWorld();
  const cam = camera.position.clone();
  // the view: a zoom and the backplate point in the middle, kept for the next visit
  const KEY = "ken-office-view";
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? "null") as { z: number; cx: number; cy: number } | null;
    } catch {
      return null;
    }
  })();
  let zoom = saved?.z ?? 1, cx = saved?.cx ?? W / 2, cy = saved?.cy ?? H / 2;
  // crop: the view drawn now; goal: where it goes. Springs take crop to goal (x, y and the width; the height keeps
  // the box's shape), with a little overshoot
  let crop: View | null = null, goal: View | null = null, keep = false;
  let cs = { x: sprung(), y: sprung(), w: sprung() };
  const snap = (r: View) => (cs = { x: sprung(r.x), y: sprung(r.y), w: sprung(r.w) });
  /** Frames the view for the box now; `ease`: it springs there (not with reduced motion). */
  function apply(ease: boolean) {
    const bw = host.clientWidth, bh = host.clientHeight;
    if (!bw || !bh) return;
    goal = framing(bw, bh, W, H, zoom, cx, cy);
    [zoom, cx, cy] = [goal.z, goal.x + goal.w / 2, goal.y + goal.h / 2];
    keep = true;                                         // kept for the next visit when the view stops
    if (ease && crop && !motion.matches) return;
    snap((crop = goal));
    view(crop);
  }
  /** Zooms by `f` about a point of the box (css px), so that point stays where it is. */
  function zoomAt(f: number, px: number, py: number, ease = false) {
    const r = goal ?? crop, bw = host.clientWidth, bh = host.clientHeight;
    if (!r || !bw || !bh) return;
    const ix = r.x + (px / bw) * r.w, iy = r.y + (py / bh) * r.h;
    const z = Math.min(ZOOM.max, Math.max(ZOOM.min, zoom * f)), k = zoom / z;
    [zoom, cx, cy, raw, glide] = [z, ix + (0.5 - px / bw) * r.w * k, iy + (0.5 - py / bh) * r.h * k, null, null];
    apply(ease);
  }
  // a drag: `raw` is its own middle, which may go past the room's edges; the view follows it there a little, as on
  // a rubber band, and springs back when you let go. `glide`: the drag's speed (css px/s), which runs on and slows.
  let raw: { x: number; y: number } | null = null, glide: { x: number; y: number } | null = null;
  function pan(dx: number, dy: number, ease = false) {
    const r = goal ?? crop;
    if (!r) return;
    raw ??= { x: cx, y: cy };
    raw.x -= (dx / host.clientWidth) * r.w;
    raw.y -= (dy / host.clientHeight) * r.h;
    [cx, cy] = [raw.x, raw.y];
    apply(ease);
    if (ease || motion.matches || !goal) return void (raw = null);
    const R = goal.w * 0.05, rub = (e: number) => R * Math.tanh(e / (2 * R));
    crop = { ...goal, x: goal.x + rub(raw.x - cx), y: goal.y + rub(raw.y - cy) };
    snap(crop);
    view(crop);
  }
  function fit() {
    [zoom, cx, cy, raw, glide] = [ZOOM.min, W / 2, H / 2, null, null];
    apply(true);
  }
  function view(r: View) {
    camera.setViewOffset(W, H, r.x, r.y, r.w, r.h);
    camera.updateProjectionMatrix();
    const s = host.clientWidth / r.w;
    host.style.backgroundSize = `${W * s}px ${H * s}px`;
    host.style.backgroundPosition = `${-r.x * s}px ${-r.y * s}px`;
  }

  // ── the agents ──
  const live = new Map<string, Live>();
  const zzz = new Map<string, THREE.Object3D[]>();
  const counter = (i: number): [THREE.Vector3, number] => {
    const w = layout.waiting, last = w.length - 1, yaw = layout.waiting_rot_y;
    const k = [1, 0, 2][i] ?? i;                         // the first one in the middle, in front of the counter
    if (i <= last) return [new V().fromArray(w[k]!), yaw[k] ?? 0];
    const a = new V().fromArray(w[last]!), b = new V().fromArray(w[Math.max(0, last - 1)]!);   // a queue past the last spot
    return [a.clone().add(a.clone().sub(b).setY(0).normalize().multiplyScalar(0.8 * (i - last))), yaw[last] ?? 0];
  };
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  /** Takes a body or a zzz out of the scene, with its own materials (the geometry and the textures are shared). */
  const drop = (o: THREE.Object3D) => {
    scene.remove(o);
    o.traverse((x) => {
      if (x instanceof THREE.Mesh || x instanceof THREE.Sprite) (x.material as THREE.Material).dispose();
    });
  };

  function set(o: Office) {
    for (const [name, l] of live) {
      if (o.agents.some((a) => a.name === name)) continue;
      drop(l.m.g);
      if (l.mark) drop(l.mark);
      live.delete(name);
    }
    // the corners: one for each agent in the office, a rug of its colour; the others go
    const used = new Map(o.agents.map((a) => [a.seat ?? "", a]));
    for (const [id, p] of placed) {
      if (used.has(id)) continue;
      scene.remove(p.g);
      p.rug.dispose();
      placed.delete(id);
    }
    for (const [id, a] of used) {
      const s = spots.get(id);
      if (!s) continue;
      let p = placed.get(id);
      if (!p) {
        p = corner(s);
        placed.set(id, p);
        scene.add(p.g);
      }
      p.rug.color.set(`#${tone(a.slot)[0]}`).multiplyScalar(0.4);   // linear: about 0.66 of the body in sRGB, as in Blender
      if (p.chair) p.chair.rotation.y = (p.chair.userData.y0 as number) + (a.doing === "away" ? 0.9 : 0);
    }
    const waiters = o.agents.filter((a) => a.doing === "waiting");
    for (const a of o.agents) {
      const s = spots.get(a.seat ?? "");
      if (!s) continue;
      const i = waiters.indexOf(a), place = i >= 0 ? `counter${i}` : `seat:${s.id}`;
      const [goal, yaw] = i >= 0 ? counter(i) : [new V().fromArray(s.seat), s.seat_rot_y];
      let l = live.get(a.name);
      if (!l) {
        const [shape] = tone(a.slot);
        const m = mascot(`#${shape}`, facesOf(a.name, (mood) => features(a.name, INK, mood)), a.name);
        l = life(a, m, goal, yaw, 0);
        l.mark = new THREE.Sprite(new THREE.SpriteMaterial({ depthTest: false, depthWrite: false, toneMapped: false }));
        l.mark.center.set(0.5, 0);
        l.mark.renderOrder = 10;
        l.mark.visible = false;
        l.mark.userData.key = a.name;
        live.set(a.name, l);
        scene.add(m.g, l.mark);
      }
      const atSeat = l.place.startsWith("seat:"), was = l.a.doing, exit = new V().fromArray(s.exit);
      const out = exit.clone().add(exit.clone().sub(new V().fromArray(s.seat)).setY(0).normalize().multiplyScalar(1.4)).setY(0);
      if (!l.place || motion.matches || (atSeat && l.place !== `seat:${s.id}` && i < 0) || (was === "away" && a.doing === "away")) {
        l.route = [];
        l.m.g.position.copy(goal);
        l.m.g.rotation.y = yaw;
        l.going = null;
      } else if (a.doing === "away") {                   // paused: a wave, then it walks out and fades
        l.route = atSeat ? [exit, out] : [out];
        l.from = l.m.g.position.clone();
        [l.out, l.going, l.hold] = [out, "out", t + LEN.wave];
        act(l, "wave");
      } else if (was === "away") {                       // back: it walks in from there, and sits down
        l.m.g.position.copy(out);
        l.route = i >= 0 ? [goal] : [exit, goal];
        l.from = out.clone();
        [l.out, l.going] = [out, "in"];
      } else if (l.place !== place) {
        l.route = atSeat || i < 0 ? [exit, goal] : [goal];
        l.from = l.m.g.position.clone();
      }
      if (was === "dozing" && a.doing === "working") act(l, "stretch");   // woken: a stretch and a yawn
      if (a.doing !== "waiting") l.handed = false;
      l.a = a;
      l.place = place;
      l.yaw = yaw;
      l.floor = i >= 0 ? goal.y : s.pos[1];
      l.m.g.visible = a.doing !== "away" || l.going === "out";
      const dozing = a.doing === "dozing";
      if (dozing && !zzz.has(a.name)) {
        const z = zzzTpl.clone(true);
        z.userData.s = z.scale.clone();
        z.traverse((x) => {
          if (x instanceof THREE.Mesh || x instanceof THREE.Sprite) x.material = (x.material as THREE.Material).clone();
        });
        scene.add(z);
        zzz.set(a.name, [z]);
      } else if (!dozing && zzz.has(a.name)) {
        zzz.get(a.name)!.forEach(drop);
        zzz.delete(a.name);
      }
    }
    for (const [name, zs] of zzz) {
      if (live.has(name)) continue;
      zs.forEach(drop);
      zzz.delete(name);
    }
    // the away signs and the tray
    signs.clear();
    for (const a of o.agents) {
      const s = spots.get(a.seat ?? "");
      if (!s || a.doing !== "away") continue;
      const sign = awayTpl.clone(true);
      sign.position.fromArray(s.sign);
      sign.rotation.y = s.rot_y;
      signs.add(sign);
    }
    tray.clear();
    for (let k = 0; k < Math.min(5, o.cards); k++) {
      const c = cardTpl.clone(true);
      c.position.y = k * (cardH + 0.003);
      c.rotation.y = Math.sin(k * 2.1) * 0.25;
      c.traverse((x) => (x.userData.key = ":tray"));
      tray.add(c);
    }
    remote = o.remote;
    if (screen) screen.visible = remote.length > 0;
    for (const a of remote) {
      if (callFaces.has(callKey(a))) continue;
      const img = new Image();
      img.onload = drawCall;
      callFaces.set(callKey(a), img);
      void features(a.name, INK, CALL_MOOD[a.doing]).then((svg) => (img.src = svgUri(svg)), () => {});
    }
    drawCall();
  }

  function resize() {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h);
    apply(false);   // the same zoom and middle, for the box's new size
  }
  const sizes = new ResizeObserver(resize);
  sizes.observe(host);
  host.append(renderer.domElement);
  resize();

  // ── a click on a body, Ken, the tray or the screen; a hover shows that agent's name; the wheel or a pinch zooms,
  //    a drag pans, a double click zooms in at that point (at the most, the whole room again). A press that moved
  //    under 6 px is still a click. The thing under the pointer springs up, a press squashes it, and the bodies that
  //    are awake turn a little to the pointer (a mouse: a touch has no hover). ──
  const canvas = renderer.domElement;
  const ray = new THREE.Raycaster(), ptr = new THREE.Vector2(), ground = new THREE.Plane(new V(0, 1, 0), 0), aimAt = new V();
  let hover: string | null = null, pressed: string | null = null, tap: string | null = null, aim: THREE.Vector3 | null = null, later = 0;
  const hit = (e: PointerEvent | MouseEvent): string | null => {
    const r = canvas.getBoundingClientRect();
    ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const shown = [...live.values()].filter((l) => l.m.g.visible);
    const targets = [ken.g, ...shown.map((l) => l.m.g), ...shown.flatMap((l) => (l.mark?.visible ? [l.mark] : [])), tray, ...(screen?.visible ? [screen] : [])];
    for (const x of ray.intersectObjects(targets, true)) {
      for (let o: THREE.Object3D | null = x.object; o; o = o.parent) if (typeof o.userData.key === "string") return o.userData.key;
    }
    return null;
  };
  // the tray and the screen spring as one piece; a body squashes and stretches (step)
  const things = new Map<string, { o: THREE.Object3D; s: Spring; base: THREE.Vector3 }>(
    [[":tray", tray] as const, [":remote", screen] as const].flatMap(([k, o]) => (o ? [[k, { o, s: sprung(), base: o.scale.clone() }]] : [])));
  const springOf = (k: string | null): Spring | undefined =>
    !k ? undefined : k === ":ken" ? kenLife.sq : live.get(k)?.sq ?? things.get(k)?.s;
  const poke = (k: string | null, v: number) => {
    const s = springOf(k);
    if (s && !motion.matches) s.v += v;
  };
  const down = new Map<number, { x: number; y: number }>();
  let moved = 0, last = 0, vel = { x: 0, y: 0 };
  const local = (e: MouseEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const dragging = () => down.size > 0 && moved > 5;
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    if (!down.size) [moved, vel, glide, last, pressed] = [0, { x: 0, y: 0 }, null, e.timeStamp, hit(e)];
    down.set(e.pointerId, local(e));
  };
  const onMove = (e: PointerEvent) => {
    const was = down.get(e.pointerId);
    if (!was) {                                          // a hover
      if (e.pointerType !== "mouse") return;
      const k = hit(e);
      aim = ray.ray.intersectPlane(ground, aimAt);
      if (k !== hover) poke(k, 1.3);
      if (k && k !== hover) play("tick");
      hover = k;
      canvas.style.cursor = k ? "pointer" : zoom > ZOOM.min ? "grab" : "";
      for (const el of labels.children) el.classList.toggle("hv", !!k && (el as HTMLElement).dataset.k === k);
      return;
    }
    const at = local(e), other = [...down].find(([id]) => id !== e.pointerId)?.[1];
    down.set(e.pointerId, at);
    if (other) {                                         // two fingers: pinch about their middle, and pan with it
      moved = Infinity;
      const d0 = Math.hypot(was.x - other.x, was.y - other.y), d1 = Math.hypot(at.x - other.x, at.y - other.y);
      pan((at.x - was.x) / 2, (at.y - was.y) / 2);
      if (d0 > 0) zoomAt(d1 / d0, (at.x + other.x) / 2, (at.y + other.y) / 2);
      return;
    }
    moved += Math.abs(at.x - was.x) + Math.abs(at.y - was.y);
    const dt = Math.max(1, e.timeStamp - last) / 1000;
    last = e.timeStamp;
    vel = { x: vel.x * 0.5 + ((at.x - was.x) / dt) * 0.5, y: vel.y * 0.5 + ((at.y - was.y) / dt) * 0.5 };
    if (moved > 5) {
      pressed = null;
      canvas.style.cursor = zoom > ZOOM.min ? "grabbing" : "";
      pan(at.x - was.x, at.y - was.y);
    }
  };
  const onUp = (e: PointerEvent) => {
    if (!down.delete(e.pointerId) || down.size) return;
    raw = null;                                          // the rubber band lets go
    if (pressed) poke(pressed, 1);                      // the press springs back
    [tap, pressed] = [pressed, null];                    // the click goes to the pressed body: its squash may leave the pointer
    if (moved > 5 && moved < Infinity && e.timeStamp - last < 80 && Math.hypot(vel.x, vel.y) > 60 && !motion.matches) glide = vel;
  };
  const onLeave = () => {
    [hover, aim] = [null, null];
    for (const el of labels.children) el.classList.remove("hv");
  };
  const onClick = (e: MouseEvent) => {
    if (moved > 5) return;                               // the end of a drag, not a click
    const k = tap ?? hit(e);
    if (!k) return;
    play("pop");
    hi(k);                                               // at once, also on the body already open
    clearTimeout(later);
    if (motion.matches) pick(k);
    else later = window.setTimeout(() => pick(k), 90);  // the bounce first, then the panel
  };
  const onDouble = (e: MouseEvent) => {
    const at = local(e);
    if (zoom >= ZOOM.max - 0.01) fit();
    else zoomAt(1.5, at.x, at.y, true);
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : 1);   // lines, in Firefox
    const at = local(e);
    zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), at.x, at.y, true);   // ctrl: a trackpad pinch
  };
  canvas.style.touchAction = "none";
  const on: [string, (e: never) => void][] = [["pointerdown", onDown], ["pointermove", onMove], ["pointerup", onUp],
    ["pointercancel", onUp], ["pointerleave", onLeave], ["click", onClick], ["dblclick", onDouble], ["wheel", onWheel]];
  for (const [k, f] of on) canvas.addEventListener(k, f as EventListener, { passive: k !== "wheel" });

  // ── the ring under the body of the open panel, in its colour, as in a strategy game ──
  const ringTex = canvasTexture(256, 256, (x) => {
    x.strokeStyle = "#fff";
    x.lineWidth = 10;
    x.beginPath();
    x.arc(128, 128, 100, 0, Math.PI * 2);
    x.stroke();
    x.lineWidth = 12;
    x.setLineDash([30, 22]);
    x.beginPath();
    x.arc(128, 128, 118, 0, Math.PI * 2);
    x.stroke();
  });
  const ringMat = new THREE.MeshBasicMaterial({ map: ringTex, transparent: true, depthWrite: false, toneMapped: false });
  const ring = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.renderOrder = 2;
  ring.visible = false;
  scene.add(ring);
  let sel: string | null = null, tinted: string | null = null;
  const ringS = sprung();
  const act = (l: Live, k: Act) => {
    if (!motion.matches && l.m.g.visible) l.act = { k, t: 0 };
  };
  /** A body picked: a hi hop, or a startled jump when it dozes (not again while it does one). */
  const hi = (k: string) => {
    const l = k === ":ken" ? kenLife : live.get(k);
    if (l && l.act?.k !== "hi" && l.act?.k !== "startle") act(l, l.a.doing === "dozing" ? "startle" : "hi");
  };

  // ── dust in the light of the windows (on the back wall, from x -0.5 to 5): a few dozen soft specks that drift down
  //    the beams, in front of them (none with reduced motion) ──
  const MOTES = 36, dust = new Float32Array(MOTES * 3), seeds = Array.from({ length: MOTES }, () => [Math.random(), Math.random(), Math.random(), Math.random() * 9] as const);
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute("position", new THREE.BufferAttribute(dust, 3));
  const dustMat = new THREE.PointsMaterial({ color: "#fff1d0", transparent: true, opacity: 0.6, depthWrite: false, toneMapped: false,
    blending: THREE.AdditiveBlending, map: canvasTexture(32, 32, (x) => {
      const g = x.createRadialGradient(16, 16, 0, 16, 16, 16);
      g.addColorStop(0, "rgba(255,255,255,1)");
      g.addColorStop(1, "rgba(255,255,255,0)");
      x.fillStyle = g;
      x.fillRect(0, 0, 32, 32);
    }) });
  const motes = new THREE.Points(dustGeo, dustMat);
  motes.frustumCulled = false;
  scene.add(motes);

  // ── each frame ──
  const timer = new THREE.Timer();
  let t = 0;
  const v = new V();
  function step(l: Live, dt: number, still: boolean) {
    const { g, inner, faces, fmat, shadow, held } = l.m, key = l.a.name;
    if (held) held.visible = l.a.doing === "waiting" && !l.route.length && !l.handed;
    let face: Face = "base";
    inner.position.set(0, 0, 0);
    inner.rotation.set(0, 0, 0);
    inner.scale.set(1, 1, 1);
    if (l.route.length && still) {
      g.position.copy(l.route.at(-1)!);
      l.route = [];
    }
    const holding = l.route.length > 0 && t < l.hold, next = holding ? undefined : l.route[0];
    if (l.going && l.out) {                              // walking out or in: it fades near its way out
      fade(l, l.route.length ? Math.min(1, g.position.distanceTo(l.out) / 0.9) : 1);
      if (!l.route.length) {
        if (l.going === "out") g.visible = false;
        l.going = null;
      }
    }
    if (next) {                                          // walking: a waddle, then its yaw at the end
      const d = v.copy(next).sub(g.position).setY(0), dist = d.length(), stride = 1.3 * dt;
      const leg = Math.max(0.001, Math.hypot(next.x - l.from.x, next.z - l.from.z));
      if (dist <= stride) {
        g.position.copy(next);
        l.from = next.clone();
        l.route.shift();
        if (!l.route.length && l.place.startsWith("counter")) arrive(l);
      } else {
        g.position.addScaledVector(d.normalize(), stride);
        g.position.y = THREE.MathUtils.lerp(l.from.y, next.y, 1 - (dist - stride) / leg);
        g.rotation.y += wrap(Math.atan2(d.x, d.z) - g.rotation.y) * Math.min(1, dt * 8);
      }
      const ph = t * 9 + l.phase;
      inner.position.y = Math.abs(Math.sin(ph)) * 0.06;
      inner.rotation.z = Math.sin(ph) * 0.09;
      shadow.position.y = 0.004;
      if (Math.floor(ph / Math.PI) !== Math.floor((ph - 9 * dt) / Math.PI)) burst(g.position, 2, "puff");   // a hop lands
    } else {
      shadow.position.y = holding ? 0.004 : (l.floor - g.position.y) / S + 0.004;   // on the floor, under a body in a chair too
      // a body that is awake turns up to 15° to the pointer's point on the floor; the one under it, to you
      const awake = !still && l.a.doing !== "dozing" && l.a.doing !== "away";
      const toward = (x: number, z: number, most: number) => clamp(wrap(Math.atan2(x - g.position.x, z - g.position.z) - l.yaw), most);
      if (l.gaze && t > l.gaze.until) l.gaze = null;
      const want = !awake ? 0 : l.gaze ? toward(l.gaze.at.x, l.gaze.at.z, 1.4) : hover === key ? toward(cam.x, cam.z, 0.5)
        : aim ? toward(aim.x, aim.z, 0.26) : 0;
      l.look += (want - l.look) * Math.min(1, dt * 5);
      if (!holding) g.rotation.y += wrap(l.yaw + l.look + l.twist - g.rotation.y) * Math.min(1, dt * 6);
      const w = still ? 0 : 1, p = t + l.phase;
      switch (l.a.doing) {
        case "working":                                  // leaning in, a quick busy jiggle, reading then glad
          inner.rotation.x = 0.08;
          inner.position.y = w * Math.abs(Math.sin(p * 11)) * 0.012;
          inner.rotation.z = w * Math.sin(p * 2.3) * 0.035;
          face = still || p % 4 < 2.8 ? (still ? "glad" : "read") : "glad";
          break;
        case "waiting":                                  // standing at the counter with its card, a gentle bob
          inner.position.y = w * (0.5 + 0.5 * Math.sin(p * 2.2)) * 0.025;
          inner.rotation.z = w * Math.sin(p * 1.1) * 0.02;
          break;
        case "dozing":                                   // slumped, slow breath, eyes shut, a nod now and then
          inner.rotation.set(0.2 + w * 0.12 * Math.max(0, Math.sin(p * 0.8)) ** 16, 0, 0.12);
          inner.scale.y = 1 + w * Math.sin(p * 0.9) * 0.025;
          face = "shut";
          break;
        default:                                         // idle: still, a slow breath
          inner.scale.y = 1 + w * Math.sin(p * 1.6) * 0.012;
      }
      if (!still && face !== "shut") {
        l.blink -= dt;
        if (l.blink < 0.12) face = "shut";
        if (l.blink <= 0) l.blink = 2.5 + Math.random() * 3;
      }
      if (!still && !l.act && t >= l.next) {             // now and then, a small thing of its own
        const sit = l.place.startsWith("seat:") && spots.get(l.place.slice(5))?.pose !== "stand";
        const n = nextAct(l === kenLife ? "ken" : l.a.doing, sit, Math.random);
        l.next = t + n.wait;
        if (n.act) act(l, n.act);
      }
    }
    // on top: what it does now, and the squash of a hover or a press
    for (const o of Object.values(l.m.hand)) o.visible = false;
    l.twist = 0;
    if (l.act) face = actOn(l, dt) ?? face;
    spring(l.sq, pressed === key ? -0.1 : 0, dt, 420, 14);
    spring(l.grow, hover === key ? 1.04 : 1, dt, 300, 18);
    const q = l.sq.x, k = l.grow.x;
    inner.scale.multiply(v.set((1 - q / 2) * k, (1 + q) * k, (1 - q / 2) * k));
    fmat.map = faces[face];
  }
  /** A body's opacity (it walks out or in); see-through only while it fades: an opaque body keeps the depth right. */
  function fade(l: Live, op: number) {
    for (const m of l.m.own) {
      const see = op < 1 || m === l.m.fmat || m === l.m.shadow.material;
      if (m.transparent !== see) [m.transparent, m.needsUpdate] = [see, true];   // OPAQUE is a shader define
      m.opacity = op;
    }
  }
  /** An action's frame, on top of the body's state: u runs from 0 to 1. Returns the face it shows, if any. */
  function actOn(l: Live, dt: number): Face | undefined {
    const a = l.act!, u = (a.t += dt) / LEN[a.k], { inner, hand } = l.m, arc = Math.sin(Math.PI * Math.min(1, u));
    const show = (o: THREE.Object3D | undefined) => o && (o.visible = true);
    if (u >= 1) return void (l.act = null);
    switch (a.k) {
      case "hi":                                         // a small hop, glad
        inner.position.y += 0.12 * arc;
        return "glad";
      case "startle": {                                  // a dozing body wakes with a jump, looks, and drops off again
        const up = u < 0.75 ? 1 : (1 - u) / 0.25;
        inner.rotation.x *= 1 - up;
        inner.rotation.z *= 1 - up;
        inner.position.y += u < 0.3 ? 0.2 * Math.sin((Math.PI * u) / 0.3) : 0;
        return u < 0.75 ? "base" : "shut";
      }
      case "stretch":                                    // up tall and thin, leaning back, eyes shut at the top
        inner.scale.y *= 1 + 0.1 * arc;
        inner.scale.x *= 1 - 0.04 * arc;
        inner.scale.z *= 1 - 0.04 * arc;
        inner.rotation.x -= 0.14 * arc;
        return arc > 0.6 ? "shut" : undefined;
      case "look":                                       // a look round: one side, then the other
        l.twist = 0.7 * Math.sin(2 * Math.PI * u);
        return undefined;
      case "sip":                                        // the mug up, a lean back, eyes shut, then glad
        show(hand.mug);
        hand.mug?.position.setY(tpl.top * (0.36 + 0.2 * arc));
        inner.rotation.x -= 0.1 * arc;
        return u > 0.8 ? "glad" : arc > 0.7 ? "shut" : undefined;
      case "spin":                                       // a turn round in the chair
        inner.rotation.y = 2 * Math.PI * (u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2);
        return "glad";
      case "phone":                                      // head down to the phone
        show(hand.phone);
        inner.rotation.x += 0.16 * arc;
        return "read";
      case "bulb":                                       // thinking (the bubble), then an idea: a hop, glad
        inner.position.y += u > 0.5 && u < 0.65 ? 0.07 * Math.sin((Math.PI * (u - 0.5)) / 0.15) : 0;
        return u > 0.5 ? "glad" : "read";
      case "file":                                       // Ken: to the shelf, a binder out, back to us, reading it
        l.twist = u < 0.45 ? SHELF : 0;
        inner.rotation.x += u > 0.2 && u < 0.45 ? 0.12 * Math.sin((Math.PI * (u - 0.2)) / 0.25) : 0;
        if (u > 0.38 && u < 0.96) show(hand.binder);
        return u > 0.5 ? "read" : undefined;
      case "cheer":                                      // two happy jumps
        inner.position.y += 0.16 * Math.abs(Math.sin(2 * Math.PI * u));
        inner.rotation.z += 0.08 * Math.sin(2 * Math.PI * u);
        return "glad";
      case "shrug":                                      // up and wide for a moment, a tilt, eyes to the side
        inner.scale.x *= 1 + 0.06 * arc;
        inner.scale.z *= 1 + 0.06 * arc;
        inner.position.y += 0.03 * arc;
        inner.rotation.z += 0.1 * Math.sin(Math.PI * 2 * u) * arc;
        return "read";
      case "catch":                                      // a hop to catch it, glad
        inner.position.y += 0.1 * arc;
        return "glad";
      case "wave":                                       // a rock from side to side, glad
        inner.rotation.z += 0.12 * Math.sin(u * Math.PI * 6) * arc;
        inner.position.y += 0.03 * arc;
        return "glad";
      default:
        return undefined;
    }
  }
  // Ken's turn to his shelf: away from the counter's middle
  const SHELF = wrap(Math.atan2(layout.ken.pos[0] - layout.counter.center[0], layout.ken.pos[2] - layout.counter.center[2]) - layout.ken.rot_y);
  /** A body reached the counter: Ken turns to it and waves (with a binder in hand, he only turns). */
  function arrive(l: Live) {
    kenLife.gaze = { at: l.m.g.position, until: t + 2.4 };
    if (kenLife.act?.k !== "file") act(kenLife, "wave");
    if (motion.matches) return;
    // its card lands in the tray with a flip, and then its "!" pops up
    l.bang = t + 0.6;
    const from = l.m.inner.localToWorld(v.set(0, 0.42 * tpl.top, 0.58 * tpl.width)).clone();
    const to = trayTop();
    fly(card(), 0.6, (u, o) => {
      o.position.lerpVectors(from, to, u).y += 0.35 * Math.sin(Math.PI * u);
      o.rotation.set(2 * Math.PI * u, 0, 0);
    }, () => {
      burst(to, 4, "puff");
      play("ding");
    });
  }
  const trayTop = () => new V().fromArray(layout.tray).add(v.set(0, Math.min(5, tray.children.length) * (cardH + 0.003) + 0.01, 0));
  const card = () => {
    const c = cardTpl.clone(true);
    c.scale.setScalar(2);
    return c;
  };

  // ── things that fly: a card, a paper plane. path(u, o) places o for u from 0 to 1; done: at the end ──
  const flights: { o: THREE.Object3D; t: number; d: number; path: (u: number, o: THREE.Object3D) => void; done?: () => void }[] = [];
  function fly(o: THREE.Object3D, d: number, path: (u: number, o: THREE.Object3D) => void, done?: () => void) {
    path(0, o);
    scene.add(o);
    flights.push({ o, t: 0, d, path, done });
  }
  // ── puffs of dust, confetti: sprites that live a moment (a pool) ──
  const puffTex = canvasTexture(64, 64, (x) => {
    const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.5, "rgba(255,255,255,0.6)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    x.fillStyle = g;
    x.fillRect(0, 0, 64, 64);
  });
  const chipTex = canvasTexture(8, 8, (x) => {
    x.fillStyle = "#fff";
    x.fillRect(0, 0, 8, 8);
  });
  interface Bit { s: THREE.Sprite; v: THREE.Vector3; age: number; life: number; size: number; grow: number; spin: number; fall: number; flip: number }
  const bits: Bit[] = [];
  /** A burst at `at`: puffs of dust (a hop, a landing), a poof (a card gone), or confetti in `colors`. */
  function burst(at: THREE.Vector3, n: number, kind: "puff" | "poof" | "confetti", colors: string[] = ["#efe9df"]) {
    if (motion.matches) return;
    for (let i = 0; i < n; i++) {
      let b = bits.find((x) => !x.s.visible);
      if (!b) {
        if (bits.length >= 160) return;
        const s = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false, toneMapped: false }));
        s.renderOrder = 5;
        scene.add(s);
        bits.push((b = { s, v: new V(), age: 0, life: 1, size: 0, grow: 0, spin: 0, fall: 0, flip: 0 }));
      }
      const a = Math.random() * Math.PI * 2, conf = kind === "confetti", sp = conf ? 0.5 + Math.random() * 0.7 : kind === "poof" ? 0.5 : 0.35;
      b.s.visible = true;
      b.s.position.copy(at).add(v.set(Math.cos(a) * 0.05, conf ? 0 : 0.03, Math.sin(a) * 0.05));
      b.v.set(Math.cos(a) * sp, conf ? 1.6 + Math.random() * 1.2 : 0.15 + Math.random() * 0.2, Math.sin(a) * sp);
      [b.age, b.life, b.spin, b.flip] = [0, conf ? 1.1 + Math.random() * 0.4 : kind === "poof" ? 0.6 : 0.45, (Math.random() - 0.5) * 12, Math.random() * 6];
      [b.size, b.grow, b.fall] = conf ? [0.065, 0, 4] : kind === "poof" ? [0.14, 0.45, 0] : [0.06, 0.14, 0];
      const m = b.s.material;
      m.map = conf ? chipTex : puffTex;
      m.color.set(colors[i % colors.length]!);
      m.rotation = 0;
    }
  }
  function bitsOn(dt: number) {
    for (const b of bits) {
      if (!b.s.visible) continue;
      const u = (b.age += dt) / b.life;
      if (u >= 1) {
        b.s.visible = false;
        continue;
      }
      b.v.y -= b.fall * dt;
      if (!b.fall) b.v.multiplyScalar(Math.exp(-dt * 3));   // dust slows in the air
      b.s.position.addScaledVector(b.v, dt);
      const size = b.size + b.grow * u, m = b.s.material;
      b.s.scale.set(size * (b.fall ? Math.cos(b.age * 10 + b.flip) : 1), size * (b.fall ? 0.6 : 1), 1);   // confetti flips
      m.rotation += b.spin * dt;
      m.opacity = b.fall ? Math.min(1, (1 - u) * 4) : 0.75 * (1 - u);
    }
  }
  // the paper plane: a nose, two wings and a keel
  const planeGeo = new THREE.BufferGeometry();
  planeGeo.setAttribute("position", new THREE.Float32BufferAttribute([
    0, 0, 0.16, -0.1, 0.01, -0.08, 0, 0, -0.06, 0, 0, 0.16, 0, 0, -0.06, 0.1, 0.01, -0.08,
    0, 0, 0.16, 0, 0, -0.06, 0, -0.04, -0.07], 3));
  planeGeo.computeVertexNormals();
  const planeMat = new THREE.MeshStandardMaterial({ color: "#fbf8f2", roughness: 0.7, side: THREE.DoubleSide, flatShading: true });
  const liveOf = (who: string) => live.get(who);
  /** You answered a card of `who`. */
  function answered(who: string, yes: boolean) {
    const l = liveOf(who);
    if (l) {
      l.handed = true;
      l.hold = t + (yes ? LEN.cheer : LEN.shrug) + 0.2;   // its walk back waits for the moment
    }
    if (motion.matches) return;
    const from = trayTop();
    if (yes) {                                          // the card arcs to Ken, who catches it and files it
      const hands = ken.inner.localToWorld(new V(0, 0.45 * tpl.top, 0.7 * tpl.width));
      const shelf = new V().fromArray(layout.ken.pos).add(v.set(Math.sin(layout.ken.rot_y + SHELF) * 0.9, 1.1, Math.cos(layout.ken.rot_y + SHELF) * 0.9));
      kenLife.gaze = { at: from, until: t + 1 };
      play("whoosh");
      fly(card(), 0.55, (u, o) => {
        o.position.lerpVectors(from, hands, u).y += 0.5 * Math.sin(Math.PI * u);
        o.rotation.set(-Math.PI * u, 0, 0.6 * u);
      }, () => {
        act(kenLife, "catch");
        fly(card(), 0.45, (u, o) => {
          o.position.lerpVectors(hands, shelf, u).y += 0.2 * Math.sin(Math.PI * u);
          o.scale.setScalar(2 * (1 - 0.7 * u));
        });
      });
      if (l) {
        act(l, "cheer");
        play("cheer");
        const [shape] = tone(l.a.slot);
        burst(l.m.g.position.clone().add(v.set(0, tpl.top * S, 0)), 32, "confetti", [`#${shape}`, `#${TONES.light[l.a.slot % TONES.light.length]![0]}`, "#fffaf0"]);
      }
    } else {                                            // the card flutters down and is gone in a poof
      // (to the side, past the body in front of the counter: along the screen's right, (1, 0, -1))
      play("whoosh");
      const floor = layout.counter.dais_h, sway = Math.random() * 6, side = (u: number) => 0.55 * u + 0.12 * Math.sin(u * 7 + sway) * u;
      fly(card(), 1.1, (u, o) => {
        o.position.copy(from).add(v.set(side(u), 0.2 * Math.sin(Math.PI * Math.min(1, u * 2.5)) - (from.y - floor) * u * u, -side(u)));
        o.rotation.set(0.5 * Math.sin(u * 9 + sway), u * 2, 0.4 * Math.cos(u * 8));
      }, () => burst(v.copy(from).setY(floor + 0.05).add(new V(side(1), 0, -side(1))), 10, "poof"));
      if (l) act(l, "shrug");
    }
  }
  /** You gave `who` a commitment: a paper plane flies from the counter to it, and it catches it. */
  function gave(who: string) {
    const l = liveOf(who);
    if (!l || motion.matches || !l.m.g.visible) return;
    const from = trayTop().add(v.set(0, 0.25, 0)), aim = new V(), was = new V();
    const target = () => aim.copy(l.m.g.position).add(v.set(0, tpl.top * S * 0.75, 0));
    play("whoosh");
    const plane = new THREE.Mesh(planeGeo, planeMat);
    plane.scale.setScalar(1.8);
    fly(plane, THREE.MathUtils.clamp(from.distanceTo(target()) / 3.2, 0.9, 1.8), (u, o) => {
      was.copy(o.position);
      o.position.lerpVectors(from, target(), u).y += 1.5 * Math.sin(Math.PI * u);
      if (u > 0) o.lookAt(v.copy(o.position).multiplyScalar(2).sub(was));   // its nose to where it goes
    }, () => {
      act(l, "catch");
      burst(target(), 4, "puff");
      play("pop");
    });
  }
  // the bubbles over the heads: thinking (three dots that run), then an idea (a bulb)
  const bubble = (draw: (x: CanvasRenderingContext2D) => void) => canvasTexture(128, 128, (x) => {
    x.fillStyle = "#fff";
    x.shadowColor = "rgba(31,31,28,0.3)";
    x.shadowBlur = 6;
    x.shadowOffsetY = 2;
    x.beginPath();
    x.roundRect(12, 22, 104, 66, 33);
    x.arc(44, 100, 9, 0, Math.PI * 2);
    x.fill();
    x.beginPath();
    x.arc(32, 117, 5, 0, Math.PI * 2);
    x.fill();
    x.shadowColor = "transparent";
    draw(x);
  });
  const DOTS = [0, 1, 2].map((n) => bubble((x) => {
    for (let i = 0; i < 3; i++) {
      x.fillStyle = i === n ? "#1f1f1c" : "#bdb9b0";
      x.beginPath();
      x.arc(40 + i * 24, 55, 8, 0, Math.PI * 2);
      x.fill();
    }
  }));
  const BULB = bubble((x) => {
    x.fillStyle = "#f2b630";
    x.beginPath();
    x.arc(64, 49, 17, 0, Math.PI * 2);
    x.fill();
    x.fillStyle = "#7d7a73";
    x.fillRect(57, 64, 14, 11);
    x.strokeStyle = "#f2b630";
    x.lineWidth = 4;
    x.lineCap = "round";
    for (const a of [-2.4, -1.57, -0.74]) {
      x.beginPath();
      x.moveTo(64 + Math.cos(a) * 24, 49 + Math.sin(a) * 24);
      x.lineTo(64 + Math.cos(a) * 31, 49 + Math.sin(a) * 31);
      x.stroke();
    }
  });
  /** The bubble over a body's head now, if any. */
  function badge(l: Live): THREE.Texture | null {
    const a = l.act;
    if (l.a.doing === "waiting") return l.handed || t < l.bang ? null : BANG;
    if (a?.k === "bulb" && a.t / LEN.bulb >= 0.5) return BULB;
    if (l.a.doing === "working" || a?.k === "bulb") return DOTS[motion.matches ? 2 : Math.floor(t * 5 + l.phase) % 3]!;
    return null;
  }
  // the "!" of a body that waits for you, blue as what waits on the tray
  const BANG = canvasTexture(128, 128, (x) => {
    x.fillStyle = KEN;
    x.shadowColor = "rgba(31,31,28,0.3)";
    x.shadowBlur = 6;
    x.shadowOffsetY = 2;
    x.beginPath();
    x.arc(64, 60, 44, 0, Math.PI * 2);
    x.fill();
    x.shadowColor = "transparent";
    x.fillStyle = "#fff";
    x.font = '800 70px "Inter Variable", system-ui, sans-serif';
    x.textAlign = "center";
    x.textBaseline = "middle";
    x.fillText("!", 64, 64);
  });
  function mark(l: Live, dt: number, still: boolean) {
    const m = l.mark;
    if (!m) return;
    const tex = l.m.g.visible && !l.route.length ? badge(l) : null, mat = m.material;
    if (tex && (!m.visible || (tex === BULB) !== (mat.map === BULB))) l.markS = sprung(still ? 1 : 0.3);   // it pops in
    m.visible = !!tex;
    if (!tex) return;
    mat.map = tex;
    const s = (tex === BANG ? 0.4 : 0.36) * (still ? 1 : spring(l.markS, 1, dt, 320, 13)), inner = l.m.inner;
    const bounce = tex === BANG && !still ? 0.07 * Math.abs(Math.sin(t * 4 + l.phase)) : 0;   // a quest marker's bounce
    m.scale.set(s, s, 1);
    m.position.copy(l.m.g.position).add(v.set(0, (tpl.top * inner.scale.y + inner.position.y) * S + 0.05 + bounce, 0));
  }
  const kenLife = life({ name: ":ken", slot: 0, doing: "idle", seat: null, cards: 0 }, ken, ken.g.position, layout.ken.rot_y, layout.ken.pos[1]);
  kenLife.place = "ken";
  function frame() {
    timer.update();
    const dt = Math.min(timer.getDelta(), 0.05), still = motion.matches;
    t += dt;
    const bw = host.clientWidth, bh = host.clientHeight;
    if (glide && goal) {                                 // a drag runs on after you let go, and slows
      pan(glide.x * dt, glide.y * dt, true);
      const f = Math.exp(-dt * 4);
      glide = Math.hypot(glide.x, glide.y) * f < 20 ? null : { x: glide.x * f, y: glide.y * f };
    }
    if (crop && goal && crop !== goal && !dragging()) {   // the view springs to its goal
      const to = goal;
      spring(cs.x, to.x, dt, 170, 22);
      spring(cs.y, to.y, dt, 170, 22);
      spring(cs.w, to.w, dt, 170, 22);
      const off = Math.abs(cs.x.x - to.x) + Math.abs(cs.y.x - to.y) + Math.abs(cs.w.x - to.w);
      const fast = Math.abs(cs.x.v) + Math.abs(cs.y.v) + Math.abs(cs.w.v);
      crop = off < 0.5 && fast < 5 ? to : { x: cs.x.x, y: cs.y.x, w: cs.w.x, h: (cs.w.x * to.h) / to.w, z: to.z };
      view(crop);
    }
    if (keep && crop === goal && !dragging() && !glide && bw && bh) {
      keep = false;
      try {
        localStorage.setItem(KEY, JSON.stringify({ z: zoom, cx, cy }));
      } catch { /* private mode: the view is not kept */ }
    }
    for (const l of live.values()) {
      step(l, dt, still);
      mark(l, dt, still);
    }
    step(kenLife, dt, still);
    for (let i = flights.length - 1; i >= 0; i--) {
      const f = flights[i]!, u = Math.min(1, (f.t += dt) / f.d);
      f.path(u, f.o);
      if (u < 1) continue;
      scene.remove(f.o);
      flights.splice(i, 1);
      f.done?.();
    }
    bitsOn(dt);
    motes.visible = !still;
    if (!still && crop) {                                // the dust drifts in the light
      for (let i = 0; i < MOTES; i++) {
        const [a, b, c, ph] = seeds[i]!, f = b + 0.06 * Math.sin(t * 0.08 * (1 + c) + ph);   // f: how far down the beam
        dust.set([-0.3 + a * 5 + 0.15 * Math.sin(t * 0.11 + ph), 2.5 - 1.9 * f, -4.45 + 1.5 * f + 0.3 * c + 0.08 * Math.sin(t * 0.15 + ph * 3)], i * 3);
      }
      dustGeo.attributes.position!.needsUpdate = true;
      dustMat.size = 11 * (bw / crop.w) * renderer.getPixelRatio();
    }
    for (const [k, x] of things) {                       // the tray and the screen: a hover lifts, a press squashes
      spring(x.s, pressed === k ? -0.08 : hover === k ? 0.05 : 0, dt, 420, 14);
      x.o.scale.copy(x.base).multiplyScalar(1 + x.s.x);
    }
    const sl = sel === ":ken" ? kenLife : sel ? live.get(sel) : undefined;
    ring.visible = !!sl?.m.g.visible;
    if (sl && tinted !== sel) {
      tinted = sel;
      ringMat.color.set(sel === ":ken" ? KEN : `#${TONES.light[sl.a.slot % TONES.light.length]![0]}`);
    }
    if (sl) {
      const g = sl.m.g, r = tpl.width * S * 1.7 * (still ? 1 : spring(ringS, 1, dt, 260, 14) * (1 + 0.03 * Math.sin(t * 4)));
      ring.scale.set(r, r, 1);
      ring.position.set(g.position.x, (sl.route.length ? g.position.y : sl.floor) + 0.012, g.position.z);
      if (!still) ring.rotation.z += dt * 0.5;
    }
    for (const [name, zs] of zzz) {
      const l = live.get(name)!, g = l.m.g, a = l.act?.k === "startle" ? l.act.t / LEN.startle : 1;
      zs.forEach((z, i) => {                            // rising over the head, fading in and out, turned to us
        const k = still ? 0.5 : (t * 0.3 + i * 0.5) % 1;
        z.position.copy(g.position).add(v.set(0.05, tpl.top * S + 0.05 + k * 0.25, 0));
        z.rotation.y = Math.atan2(cam.x - z.position.x, cam.z - z.position.z);
        z.scale.copy(z.userData.s as THREE.Vector3).multiplyScalar(a < 0.15 ? 1 + 4 * a : a < 0.8 ? 0.001 : 1);   // startled: they pop
        z.traverse((x) => {
          if (x instanceof THREE.Mesh || x instanceof THREE.Sprite) {
            Object.assign(x.material, { transparent: true, opacity: still ? 1 : Math.sin(k * Math.PI) });
          }
        });
      });
    }
    renderer.render(scene, camera);
    place(dt, still);
  }
  // the links over the scene: each one above what it names, hidden when that is off the screen
  function anchor(k: string): THREE.Vector3 | null {
    if (k === ":tray") return v.fromArray(layout.tray).add(new V(0, 0.32, 0));
    if (k === ":remote") return v.fromArray(layout.remote_screen.pos).add(new V(0, layout.remote_screen.h / 2 + 0.14, 0));
    const l = live.get(k);
    if (!l) return null;
    if (l.a.doing === "away") return v.fromArray(spots.get(l.a.seat ?? "")?.sign ?? [0, -99, 0]).add(new V(0, 0.32, 0));
    return v.copy(l.m.g.position).add(new V(0, tpl.top * S + (l.mark?.visible ? 0.44 : 0.12), 0));
  }
  // (from the front: a label that would cover one nearer the bottom moves up above it; a name not shown takes no room).
  // A name that comes up springs in from its foot.
  const grows = new WeakMap<Element, Spring>();
  function place(dt: number, still: boolean) {
    const w = host.clientWidth, h = host.clientHeight, shown: { el: HTMLElement; x: number; y: number }[] = [];
    for (const el of labels.children) {
      if (!(el instanceof HTMLElement)) continue;
      const at = anchor(el.dataset.k ?? "");
      at?.project(camera);
      const on = !!at && at.z < 1 && Math.abs(at.x) <= 1.02 && Math.abs(at.y) <= 1.02;
      el.style.visibility = on ? "visible" : "hidden";
      if (on) shown.push({ el, x: ((at.x + 1) / 2) * w, y: ((1 - at.y) / 2) * h });
    }
    const taken: { x: number; y: number; w: number; h: number }[] = [];   // x: the middle, y: the bottom
    for (const x of live.values()) {                     // a name never covers a "!" or a bubble
      if (!x.mark?.visible) continue;
      const foot = v.copy(x.mark.position).project(camera), fy = ((1 - foot.y) / 2) * h, fx = ((foot.x + 1) / 2) * w;
      const top = ((1 - v.copy(x.mark.position).setY(x.mark.position.y + x.mark.scale.y).project(camera).y) / 2) * h;
      taken.push({ x: fx, y: fy, w: fy - top, h: fy - top });
    }
    for (const l of shown.sort((a, b) => b.y - a.y)) {
      const lw = l.el.offsetWidth, lh = l.el.offsetHeight;
      l.x = Math.min(Math.max(l.x, lw / 2 + 6), w - lw / 2 - 6);   // inside the room's frame
      l.y = Math.max(l.y, lh + 6);
      const quiet = l.el.classList.contains("ag") && !l.el.matches(".w, .hv, .on, :focus-visible");
      for (let k = 0; k < 8 && !quiet; k++) {
        const over = taken.find((r) => Math.abs(r.x - l.x) < (r.w + lw) / 2 + 2 && l.y > r.y - r.h - 2 && l.y - lh < r.y + 2);
        if (!over) break;
        l.y = over.y - over.h - 3;
      }
      if (!quiet) taken.push({ x: l.x, y: l.y, w: lw, h: lh });
      let g = grows.get(l.el);
      if (!g) grows.set(l.el, (g = sprung(quiet ? 0.6 : 1)));
      const s = still ? 1 : spring(g, quiet ? 0.6 : 1, dt, 380, 16);
      l.el.style.transform = `translate(${l.x}px, ${l.y}px) translate(-50%, -100%) scale(${s.toFixed(3)})`;
    }
  }
  renderer.setAnimationLoop(frame);

  return {
    set,
    zoomBy: (f) => zoomAt(f, host.clientWidth / 2, host.clientHeight / 2, true),
    fit,
    answered,
    gave,
    select(k) {
      if (k === sel) return;
      sel = k;
      ringS.x = ringS.v = 0;
      if (k) hi(k);
    },
    dispose() {
      renderer.setAnimationLoop(null);
      sizes.disconnect();
      clearTimeout(later);
      for (const [k, f] of on) canvas.removeEventListener(k, f as EventListener);
      const gone = (o: THREE.Object3D) => o.traverse((o) => {
        if (!(o instanceof THREE.Mesh || o instanceof THREE.Sprite)) return;
        o.geometry.dispose();
        for (const m of [o.material].flat() as THREE.Material[]) {
          for (const x of Object.values(m)) if (x instanceof THREE.Texture) x.dispose();
          m.dispose();
        }
      });
      gone(scene);
      for (const c of cornerTpl.values()) if (c) gone(c);
      for (const f of faceSets.values()) for (const x of Object.values(f)) x.dispose();
      for (const x of textures) x.dispose();
      env.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
      host.style.backgroundImage = "";
    },
  };

  // a canvas texture, drawn once; it is disposed with the scene
  function canvasTexture(w: number, h: number, draw: (x: CanvasRenderingContext2D) => void) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    draw(c.getContext("2d")!);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    textures.push(t);
    return t;
  }
  function letter(ch: string) {
    return canvasTexture(64, 64, (x) => {
      x.fillStyle = "#fff";
      x.font = '600 56px "Inter Variable", system-ui, sans-serif';
      x.textAlign = "center";
      x.textBaseline = "middle";
      x.fillText(ch, 32, 34);
    });
  }
  /** A tent card on a desk, its word on both faces. */
  function tent(word: string) {
    const map = canvasTexture(256, 96, (x) => {
      x.fillStyle = "#f6f3ee";
      x.fillRect(0, 0, 256, 96);
      x.fillStyle = "#3a3a36";
      x.font = '500 30px "Inter Variable", system-ui, sans-serif';
      x.textAlign = "center";
      x.textBaseline = "middle";
      x.fillText(word, 128, 50);
    });
    const g = new THREE.Group(), mat = new THREE.MeshStandardMaterial({ map, roughness: 0.8 });
    for (const s of [-1, 1]) {
      const face = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.075), mat);
      face.position.set(0, 0.035, s * 0.012);
      face.rotation.set(-s * 0.3, s < 0 ? Math.PI : 0, 0);
      g.add(face);
    }
    return g;
  }
}

/** Resolves true when the image loads, false when it does not. */
const image = (src: string) => new Promise<boolean>((ok) => {
  const i = new Image();
  i.onload = () => ok(true);
  i.onerror = () => ok(false);
  i.src = src;
});

/** A face's texture: the middle of the SVG, where Thumbs draws the eyes and mouth, on a square canvas. */
function faceTexture(svg: Promise<string>): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  void svg.then((s) => {
    const img = new Image();
    img.onload = () => {
      c.getContext("2d")!.drawImage(img, 120, 128, 160, 160, 0, 0, 256, 256);
      t.needsUpdate = true;
    };
    img.src = svgUri(s);
  }, () => {});
  return t;
}
const svgUri = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace("<svg ", '<svg width="400" height="400" '))}`;

/** env.hdr, the light on the bodies; a plain studio light when it is not there. */
async function environment(renderer: THREE.WebGLRenderer): Promise<THREE.Texture> {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const pano = await new HDRLoader().loadAsync(`${ART}env.hdr`).catch(() => null);
  const env = pano ? pmrem.fromEquirectangular(pano).texture : pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pano?.dispose();
  pmrem.dispose();
  return env;
}

/** The body to clone: mascot.glb (its biggest mesh outside `hand` and `glasses` is the body), else a stand-in: the
 *  Thumbs dome made solid, with round glasses. Its face decal is cut once, here. */
function template(gltf: GLTF | null): Body {
  let root: THREE.Object3D = gltf?.scene ?? new THREE.Group(), main: THREE.Mesh | undefined, most = 0;
  root.traverse((o) => {
    if (!(o instanceof THREE.Mesh) || inside(o, "hand") || inside(o, "glasses")) return;
    const n = o.geometry.attributes.position?.count ?? 0;
    if (n > most) [main, most] = [o, n];
  });
  if (!main) {
    root = new THREE.Group();
    const R = 0.5, H = 0.78, f = 0.08, p = [new THREE.Vector2(0, 0)];
    for (let i = 0; i <= 6; i++) {
      const a = -Math.PI / 2 + (i / 6) * (Math.PI / 2);
      p.push(new THREE.Vector2(R - f + Math.cos(a) * f, f + Math.sin(a) * f));
    }
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * (Math.PI / 2);
      p.push(new THREE.Vector2(R * Math.cos(a), H + R * Math.sin(a)));
    }
    main = new THREE.Mesh(new THREE.LatheGeometry(p, 64), new THREE.MeshStandardMaterial({ roughness: 0.45 }));
    const glasses = new THREE.Group(), rim = new THREE.MeshStandardMaterial({ color: `#${INK}`, roughness: 0.3, metalness: 0.4 });
    glasses.name = "glasses";
    for (const x of [-0.14, 0.14]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.015, 8, 32), rim);
      ring.position.set(x, 0.92, 0.47);
      glasses.add(ring);
    }
    root.add(main, glasses);
  }
  root.getObjectByName("hand")?.removeFromParent();   // the Blender render shows no mittens
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(main), size = box.getSize(new V()), s = size.x * 0.56;
  const face = new DecalGeometry(main, new V(0, box.min.y + size.y * 0.62, box.max.z), new THREE.Euler(), new V(s, s, size.z * 0.6));
  return { root, face, top: box.max.y, width: size.x };
}

const plain = (color: string) => new THREE.MeshStandardMaterial({ color, roughness: 0.9 });
/** A room for when the backplate is not there: the floor, the two back walls, Ken's dais and counter, and the screen. */
function standInRoom(layout: Layout): THREE.Object3D {
  const g = new THREE.Group();
  const box = (w: number, h: number, d: number, color: string, at: THREE.Vector3) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), plain(color));
    m.position.copy(at);
    g.add(m);
  };
  box(12.3, 0.1, 9.3, "#e9e1d6", new V(-0.15, -0.05, -0.15));
  box(12.3, 3, 0.2, "#f1eee9", new V(-0.15, 1.5, -4.7));
  box(0.2, 3, 9.3, "#ece6de", new V(-6.2, 1.5, -0.15));
  const c = layout.counter;
  const dais = new THREE.Mesh(new THREE.CylinderGeometry(c.dais_r, c.dais_r, c.dais_h, 64), plain("#cfd6e2"));
  dais.position.set(c.center[0], c.dais_h / 2, c.center[2]);
  g.add(dais);
  box(1.4, 0.62, 0.4, "#6f86b8", new V(layout.tray[0], (layout.tray[1] + c.dais_h) / 2, layout.tray[2]));
  const r = layout.remote_screen, plane = new THREE.PlaneGeometry(r.w, r.h), uv = plane.attributes.uv!;
  for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));   // glTF's UVs: v runs down
  const screen = new THREE.Mesh(plane, plain("#151820"));
  screen.name = "remote_screen";
  screen.position.fromArray(r.pos);
  screen.rotation.y = Math.PI / 2;                       // on the brick wall, facing +x
  g.add(screen);
  return g;
}
/** A corner for when its file is not there: a desk top in front of the spot and a chair (`chair`) on it. */
function standInCorner(s: Spot): THREE.Object3D {
  const g = new THREE.Group(), top = s.pose === "stand" ? 1.05 : 0.75;
  const desk = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.05, 0.7), plain("#c9a77f"));
  desk.position.set(0, top, 0.75);
  g.add(desk);
  if (s.pose !== "stand") {
    const chair = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.5, 0.5), plain(s.pose === "armchair" ? "#c9cfc4" : "#55555a"));
    chair.position.y = 0.25;
    chair.name = "chair";
    g.add(chair);
  }
  return g;
}
