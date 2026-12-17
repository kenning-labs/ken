// The Office in 3D (three.js): the room, Ken at his ledger counter, and each agent where model.ts puts it. Its body
// shows what it does: busy at its desk (working), still (idle), asleep (dozing), standing at the counter (waiting for
// you), or gone with its chair turned out (away). The art comes from Blender as files in public/office/; a file that is
// not there gets a plain stand-in, so the page works before the art arrives.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { DecalGeometry } from "three/addons/geometries/DecalGeometry.js";
import { type GLTF, GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { TONES, features } from "../faces";
import { SMILE } from "../kenart";
import type { Agent, Office, Seat } from "./model";

type V3 = [number, number, number];
/** public/office/layout.json, written with the Blender scene: glTF space (y up, metres, the room's front is +z). A
 *  `pos` is where a body's base stands; `rot_y` turns its face (+z) to where it looks; `exit` is the floor point on
 *  the way between a seat and the counter (the straight walks seat - exit - counter are clear). camera.fov: the
 *  horizontal angle, in degrees, kept on every screen. waiting: the counter's spots, the middle one first. */
export interface Layout {
  scale: number;
  camera: { pos: V3; target: V3; fov: number };
  ken: { pos: V3; rot_y: number };
  seats: (Seat & { pos: V3; rot_y: number; pose: "sit" | "stand" | "armchair"; sign: V3; exit: V3 })[];
  waiting: V3[];
  tray: V3;
  remote_screen: { pos: V3; w: number; h: number };
}
export const ART = `${import.meta.env.BASE_URL}office/`;

const V = THREE.Vector3;
const KEN = "#2751B8";
const INK = "14161a";
const tone = (slot: number) => TONES.dark[slot % TONES.dark.length]!;   // the pastel bodies of the approved render
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const inside = (o: THREE.Object3D, name: string) => {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p.name === name) return true;
  return false;
};
// Ken's face: pupils and the smile; the glasses are a part of the 3D body. Shut: no pupils (a blink).
const kenFace = (pupils: boolean) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="translate(29 33)">${
  pupils ? `<g fill="#${INK}"><circle cx="11" cy="12.4" r="2.6"/><circle cx="31.4" cy="12" r="2.4"/></g>` : ""
}<g transform="translate(5.5 23.3) scale(1.1)"><path d="${SMILE}" fill="#${INK}"/></g></g></svg>`;

type Face = "base" | "read" | "glad" | "shut";
interface Body { root: THREE.Object3D; face: THREE.BufferGeometry; top: number; width: number; hand: THREE.Object3D | null }
interface Mascot { g: THREE.Group; inner: THREE.Group; hands: THREE.Object3D[]; faces: Record<Face, THREE.Texture>; fmat: THREE.MeshStandardMaterial }
interface Live { a: Agent; m: Mascot; route: THREE.Vector3[]; from: THREE.Vector3; place: string; yaw: number; blink: number; phase: number }

export interface Scene { set(o: Office): void; dispose(): void }

/** Draws the office into `host` and places each link in `labels` (by its data-k: an agent's name, ":tray" or ":remote")
 *  over what it names. `pick` gets the key of what a click hit. Rejects when the browser cannot draw WebGL. */
export async function mount(host: HTMLElement, labels: HTMLElement, layout: Layout, pick: (key: string) => void): Promise<Scene> {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.AgXToneMapping;   // the lit things, as Blender drew them; the baked room is not tone mapped
  const gltf = new GLTFLoader();
  const load = (file: string) => gltf.loadAsync(ART + file).catch((): GLTF | null => null);
  const [room, body, props, env] = await Promise.all([load("room.glb"), load("mascot.glb"), load("props.glb"), environment(renderer)]);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#efe7da");
  scene.environment = env;
  // the sun of the Blender scene (strength 7.5, low over the street): it falls in through the windows onto the lit things.
  // Only the baked room casts, so the shadow map is drawn once.
  const sun = new THREE.DirectionalLight("#fff0da", 7.5 * Math.PI);
  sun.position.set(0.6, 0.85, -0.75).normalize().multiplyScalar(30).add(new V(0, 1, -0.5));
  sun.target.position.set(0, 1, -0.5);
  sun.castShadow = !!room;
  Object.assign(sun.shadow.camera, { left: -11, right: 11, top: 11, bottom: -11, near: 1, far: 60 });
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.02;
  scene.add(sun, sun.target);
  // the side window by the notes nook (x = 8, z 0 to 2.4): its daylight on the armchair, as a lamp just inside it
  const side = new THREE.PointLight("#fff1e0", 8);   // 8: the armchair close to ref.png
  side.position.set(7.6, 2.0, 1.2);
  if (room) scene.add(side);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  const textures: THREE.Texture[] = [];
  const S = layout.scale;
  const seats = new Map(layout.seats.map((s) => [s.id, s]));

  // ── the room: lighting baked in, so drawn unlit; a stand-in box room when room.glb is not there ──
  const roomRoot = room ? unlit(room.scene) : standInRoom(layout);
  scene.add(roomRoot);
  const chairs = new Map(layout.seats.map((s) => [s.id, roomRoot.getObjectByName(`chair_${s.id}`)]));
  for (const c of chairs.values()) if (c) {
    c.userData.y0 = c.rotation.y;
    c.traverse((x) => (x.receiveShadow = true));
  }

  // ── the bodies: one mascot, tinted for each agent, its face painted on ──
  const tpl = template(body);
  const blobTex = canvasTexture(128, 128, (x) => {
    const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, "rgba(60,45,30,0.55)");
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
  function mascot(color: string, faces: Record<Face, THREE.Texture>, key: string, ken = false): Mascot {
    const g = new THREE.Group(), inner = new THREE.Group(), clone = tpl.root.clone(true);
    const hands = tpl.hand ? [tpl.hand.clone(true), tpl.hand.clone(true)] : [];
    for (const o of [clone, ...hands]) o.traverse((o) => {
      if (inside(o, "glasses")) o.visible = ken;
      else if (o instanceof THREE.Mesh) {
        o.material = (o.material as THREE.MeshStandardMaterial).clone();
        (o.material as THREE.MeshStandardMaterial).color.set(color);
      }
      o.userData.key = key;
      o.receiveShadow = true;
    });
    const fmat = new THREE.MeshStandardMaterial({ map: faces.base, transparent: true, depthWrite: false, polygonOffset: true,
      polygonOffsetFactor: -4, roughness: 0.5 });
    const face = new THREE.Mesh(tpl.face, fmat);
    face.userData.key = key;
    face.receiveShadow = true;
    inner.add(clone, face, ...hands);
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(tpl.width * 1.25, tpl.width * 1.25),
      new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, toneMapped: false }));
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.004;
    g.add(inner, shadow);
    g.scale.setScalar(S);
    return { g, inner, hands, faces, fmat };
  }

  const ken = mascot(KEN, facesOf(" ken", (mood) => Promise.resolve(kenFace(mood !== "shut"))), "", true);   // "": no link
  ken.g.position.fromArray(layout.ken.pos);
  ken.g.rotation.y = layout.ken.rot_y;
  scene.add(ken.g);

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
  const freeTpl = prop("free_sign", () => tent("FREE DESK"));
  const cardTpl = prop("card", () => new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.004, 0.18),
    new THREE.MeshStandardMaterial({ color: "#efe8d8", roughness: 0.8 })));
  const cardH = new THREE.Box3().setFromObject(cardTpl).getSize(new V()).y;
  const signs = new THREE.Group(), tray = new THREE.Group();
  tray.position.fromArray(layout.tray);
  tray.userData.key = ":tray";
  scene.add(signs, tray);

  // ── the screen on the wall: the agents past the room's seats, on a call ──
  const screenNode = roomRoot.getObjectByName("remote_screen");
  const screen = screenNode instanceof THREE.Mesh ? screenNode : screenNode?.getObjectByProperty("isMesh", true) as THREE.Mesh | undefined;
  const call = document.createElement("canvas");
  call.width = 1024;
  call.height = 576;
  const callTex = new THREE.CanvasTexture(call);
  callTex.colorSpace = THREE.SRGBColorSpace;
  callTex.flipY = false;                                   // glTF's UVs: v runs down
  textures.push(callTex);
  if (screen) {
    screen.material = new THREE.MeshBasicMaterial({ map: callTex, toneMapped: false });
    screen.userData.key = ":remote";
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

  // ── the agents ──
  const live = new Map<string, Live>();
  const zzz = new Map<string, THREE.Object3D[]>();
  const counter = (i: number): THREE.Vector3 => {
    const w = layout.waiting, last = w.length - 1;
    if (i <= last) return new V().fromArray(w[i]!);
    const a = new V().fromArray(w[last]!), b = new V().fromArray(w[Math.max(0, last - 1)]!);   // a queue past the last spot
    return a.clone().add(a.clone().sub(b).setY(0).normalize().multiplyScalar(0.75 * (i - last)));
  };
  const cam = new V().fromArray(layout.camera.pos), trayAt = new V().fromArray(layout.tray);
  const towardUs = (p: THREE.Vector3) => {
    const d = cam.clone().sub(p).setY(0).normalize().add(trayAt.clone().sub(p).setY(0).normalize().multiplyScalar(0.6));
    return Math.atan2(d.x, d.z);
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
      live.delete(name);
    }
    const waiters = o.agents.filter((a) => a.doing === "waiting");
    for (const a of o.agents) {
      const seat = seats.get(a.seat ?? "");
      if (!seat) continue;
      const i = waiters.indexOf(a), place = i >= 0 ? `counter${i}` : `seat:${seat.id}`;
      const goal = i >= 0 ? counter(i) : new V().fromArray(seat.pos), yaw = i >= 0 ? towardUs(goal) : seat.rot_y;
      let l = live.get(a.name);
      if (!l) {
        const [shape] = tone(a.slot);
        const m = mascot(`#${shape}`, facesOf(a.name, (mood) => features(a.name, INK, mood)), a.name);
        l = { a, m, route: [], from: goal.clone(), place: "", yaw, blink: 2 + Math.random() * 3, phase: Math.random() * 10 };
        live.set(a.name, l);
        scene.add(m.g);
      }
      const atSeat = l.place.startsWith("seat:");
      if (!l.place || motion.matches || (atSeat && l.place !== `seat:${seat.id}` && i < 0) || l.a.doing === "away" || a.doing === "away") {
        l.route = [];
        l.m.g.position.copy(goal);
        l.m.g.rotation.y = yaw;
      } else if (l.place !== place) {
        l.route = atSeat || i < 0 ? [new V().fromArray(seat.exit), goal] : [goal];
        l.from = l.m.g.position.clone();
      }
      l.a = a;
      l.place = place;
      l.yaw = yaw;
      l.m.g.visible = a.doing !== "away";
      const dozing = a.doing === "dozing";
      if (dozing && !zzz.has(a.name)) {
        const zs = [0].map(() => {
          const z = zzzTpl.clone(true);
          z.traverse((x) => {
            if (x instanceof THREE.Mesh || x instanceof THREE.Sprite) x.material = (x.material as THREE.Material).clone();
          });
          scene.add(z);
          return z;
        });
        zzz.set(a.name, zs);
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
    // chairs, signs and the tray
    const away = new Set(o.agents.filter((a) => a.doing === "away").map((a) => a.seat));
    for (const [id, c] of chairs) if (c) c.rotation.y = (c.userData.y0 as number) + (away.has(id) ? 0.9 : 0);
    signs.clear();
    for (const s of layout.seats) {
      const t = away.has(s.id) ? awayTpl : o.free.includes(s.id) ? freeTpl : null;
      if (!t) continue;
      const sign = t.clone(true);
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
    for (const a of remote) {
      if (callFaces.has(callKey(a))) continue;
      const img = new Image();
      img.onload = drawCall;
      callFaces.set(callKey(a), img);
      void features(a.name, INK, CALL_MOOD[a.doing]).then((svg) => (img.src = svgUri(svg)), () => {});
    }
    drawCall();
  }

  // ── the camera: fixed, a small turn with a mouse, like a diorama ──
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
  camera.position.copy(cam);
  camera.lookAt(new V().fromArray(layout.camera.target));
  let controls: OrbitControls | null = null;
  if (matchMedia("(pointer: fine)").matches) {
    controls = new OrbitControls(camera, renderer.domElement);
    const aim = new V().fromArray(layout.camera.target).sub(cam);   // turn about where the view meets the floor
    controls.target.copy(aim.y < 0 ? cam.clone().addScaledVector(aim, -cam.y / aim.y) : cam.clone().add(aim));
    Object.assign(controls, { enablePan: false, enableZoom: false, enableDamping: true, rotateSpeed: 0.35 });
    const s = new THREE.Spherical().setFromVector3(cam.clone().sub(controls.target));
    Object.assign(controls, { minAzimuthAngle: s.theta - 0.25, maxAzimuthAngle: s.theta + 0.25, minPolarAngle: s.phi - 0.12,
      maxPolarAngle: s.phi + 0.06 });
    controls.update();
  }
  function resize() {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(layout.camera.fov / 2)) / camera.aspect));
    camera.updateProjectionMatrix();
  }
  const sizes = new ResizeObserver(resize);
  sizes.observe(host);
  host.append(renderer.domElement);
  resize();

  // ── a click on a body, the tray or the screen ──
  const ray = new THREE.Raycaster(), ptr = new THREE.Vector2();
  const hit = (e: PointerEvent | MouseEvent): string | null => {
    const r = renderer.domElement.getBoundingClientRect();
    ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const targets = [...[...live.values()].filter((l) => l.m.g.visible).map((l) => l.m.g), tray, ...(screen && remote.length ? [screen] : [])];
    for (const x of ray.intersectObjects(targets, true)) {
      for (let o: THREE.Object3D | null = x.object; o; o = o.parent) if (typeof o.userData.key === "string") return o.userData.key;
    }
    return null;
  };
  let down = { x: 0, y: 0 };
  const onDown = (e: PointerEvent) => (down = { x: e.clientX, y: e.clientY });
  const onClick = (e: MouseEvent) => {
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;   // the end of a turn, not a click
    const k = hit(e);
    if (k) pick(k);
  };
  const onMove = (e: PointerEvent) => {
    const k = hit(e);
    renderer.domElement.style.cursor = k ? "pointer" : "";
  };
  renderer.domElement.addEventListener("pointerdown", onDown);
  renderer.domElement.addEventListener("click", onClick);
  renderer.domElement.addEventListener("pointermove", onMove);

  // ── each frame ──
  const timer = new THREE.Timer();
  let t = 0;
  const v = new V();
  /** The two mittens: at the sides (swinging when it walks), typing in front, or held together at the front. */
  function hands(m: Mascot, pose: "side" | "type" | "front", swing: number) {
    const R = tpl.width / 2, H = tpl.top;
    m.hands.forEach((h, i) => {
      const s = i ? 1 : -1;
      if (pose === "type") {                             // on the desk, below the face: palms down, one hand up then the other
        h.position.set(s * 0.32 * R, 0.27 * H + Math.max(0, s * swing) * 0.03, 1.02 * R);
        h.rotation.set(Math.PI / 2, 0, 0);
      } else {                                           // fingers down, palms in
        h.position.set(pose === "front" ? s * 0.07 * R : s * 1.04 * R, (pose === "front" ? 0.36 : 0.34) * H,
          pose === "front" ? 1.12 * R : swing * s * 0.12 * R);
        h.rotation.set(Math.PI, (s * Math.PI) / 2, pose === "front" ? 0 : s * 0.25, "YXZ");
      }
    });
  }
  function step(l: Live, dt: number, still: boolean) {
    const { g, inner, faces, fmat } = l.m;
    let face: Face = "base";
    inner.position.set(0, 0, 0);
    inner.rotation.set(0, 0, 0);
    inner.scale.set(1, 1, 1);
    const next = l.route[0];
    if (next && still) {
      g.position.copy(l.route.at(-1)!);
      l.route = [];
    } else if (next) {                                   // walking: a waddle, then its yaw at the end
      const d = v.copy(next).sub(g.position).setY(0), dist = d.length(), stride = 1.3 * dt;
      const leg = Math.max(0.001, Math.hypot(next.x - l.from.x, next.z - l.from.z));
      if (dist <= stride) {
        g.position.copy(next);
        l.from = next.clone();
        l.route.shift();
      } else {
        g.position.addScaledVector(d.normalize(), stride);
        g.position.y = THREE.MathUtils.lerp(l.from.y, next.y, 1 - (dist - stride) / leg);
        g.rotation.y += wrap(Math.atan2(d.x, d.z) - g.rotation.y) * Math.min(1, dt * 8);
      }
      const ph = t * 9 + l.phase;
      inner.position.y = Math.abs(Math.sin(ph)) * 0.06;
      inner.rotation.z = Math.sin(ph) * 0.09;
      hands(l.m, "side", Math.sin(ph));
      fmat.map = faces.base;
      return;
    }
    g.rotation.y += wrap(l.yaw - g.rotation.y) * Math.min(1, dt * 6);
    const w = still ? 0 : 1, p = t + l.phase;
    switch (l.a.doing) {
      case "working":                                    // leaning in, a quick busy jiggle, reading then glad
        inner.rotation.x = 0.08;
        inner.position.y = w * Math.abs(Math.sin(p * 11)) * 0.012;
        inner.rotation.z = w * Math.sin(p * 2.3) * 0.035;
        face = still || p % 4 < 2.8 ? (still ? "glad" : "read") : "glad";
        hands(l.m, "type", w * Math.sin(p * 14));
        break;
      case "waiting":                                    // standing at the counter, a gentle bob
        inner.position.y = w * (0.5 + 0.5 * Math.sin(p * 2.2)) * 0.025;
        inner.rotation.z = w * Math.sin(p * 1.1) * 0.02;
        hands(l.m, "front", 0);
        break;
      case "dozing":                                     // slumped, slow breath, eyes shut
        inner.rotation.set(0.2, 0, 0.12);
        inner.scale.y = 1 + w * Math.sin(p * 0.9) * 0.02;
        face = "shut";
        hands(l.m, "side", 0);
        break;
      default:                                           // idle: still, a slow breath
        inner.scale.y = 1 + w * Math.sin(p * 1.6) * 0.012;
        hands(l.m, "side", 0);
    }
    if (!still && face !== "shut") {
      l.blink -= dt;
      if (l.blink < 0.12) face = "shut";
      if (l.blink <= 0) l.blink = 2.5 + Math.random() * 3;
    }
    fmat.map = faces[face];
  }
  const kenLife: Live = { a: { name: "ken", slot: 0, doing: "idle", seat: null, cards: 0 }, m: ken, route: [], from: new V(), place: "ken",
    yaw: layout.ken.rot_y, blink: 3, phase: 0 };
  function frame() {
    timer.update();
    const dt = Math.min(timer.getDelta(), 0.05), still = motion.matches;
    t += dt;
    controls?.update();
    for (const l of live.values()) step(l, dt, still);
    step(kenLife, dt, still);
    for (const [name, zs] of zzz) {
      const g = live.get(name)!.m.g;
      zs.forEach((z, i) => {                            // rising over the head, fading in and out, turned to us
        const k = still ? 0.5 : (t * 0.3 + i * 0.5) % 1;
        z.position.copy(g.position).add(v.set(0.05, tpl.top * S + 0.05 + k * 0.25, 0));
        z.rotation.y = Math.atan2(cam.x - z.position.x, cam.z - z.position.z);
        z.traverse((x) => {
          if (x instanceof THREE.Mesh || x instanceof THREE.Sprite) {
            Object.assign(x.material, { transparent: true, opacity: still ? 1 : Math.sin(k * Math.PI) });
          }
        });
      });
    }
    renderer.render(scene, camera);
    place();
  }
  // the links over the scene: each one above what it names, hidden when that is off the screen
  function anchor(k: string): THREE.Vector3 | null {
    if (k === ":tray") return v.fromArray(layout.tray).add(new V(0, 0.32, 0));
    if (k === ":remote") return v.fromArray(layout.remote_screen.pos).add(new V(0, layout.remote_screen.h / 2 + 0.14, 0));
    const l = live.get(k);
    if (!l) return null;
    if (l.a.doing === "away") return v.fromArray(seats.get(l.a.seat ?? "")?.sign ?? [0, -99, 0]).add(new V(0, 0.32, 0));
    return v.copy(l.m.g.position).add(new V(0, tpl.top * S + 0.12, 0));
  }
  // (from the front: a label that would cover one nearer the bottom moves up above it)
  function place() {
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
    for (const l of shown.sort((a, b) => b.y - a.y)) {
      const lw = l.el.offsetWidth, lh = l.el.offsetHeight;
      l.x = Math.min(Math.max(l.x, lw / 2 + 6), w - lw / 2 - 6);   // inside the room's frame
      l.y = Math.max(l.y, lh + 6);
      for (let k = 0; k < 8; k++) {
        const over = taken.find((r) => Math.abs(r.x - l.x) < (r.w + lw) / 2 + 2 && l.y > r.y - r.h - 2 && l.y - lh < r.y + 2);
        if (!over) break;
        l.y = over.y - over.h - 3;
      }
      taken.push({ x: l.x, y: l.y, w: lw, h: lh });
      l.el.style.transform = `translate(${l.x}px, ${l.y}px) translate(-50%, -100%)`;
    }
  }
  renderer.setAnimationLoop(frame);

  return {
    set,
    dispose() {
      renderer.setAnimationLoop(null);
      sizes.disconnect();
      controls?.dispose();
      renderer.domElement.removeEventListener("pointerdown", onDown);
      renderer.domElement.removeEventListener("click", onClick);
      renderer.domElement.removeEventListener("pointermove", onMove);
      scene.traverse((o) => {
        if (!(o instanceof THREE.Mesh || o instanceof THREE.Sprite)) return;
        o.geometry.dispose();
        for (const m of [o.material].flat() as THREE.Material[]) {
          for (const x of Object.values(m)) if (x instanceof THREE.Texture) x.dispose();
          m.dispose();
        }
      });
      for (const f of faceSets.values()) for (const x of Object.values(f)) x.dispose();
      for (const x of textures) x.dispose();
      env.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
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

/** env.hdr (or env.jpg), the light on the bodies; a plain studio light when neither is there. */
async function environment(renderer: THREE.WebGLRenderer): Promise<THREE.Texture> {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const pano = await new HDRLoader().loadAsync(`${ART}env.hdr`)
    .catch(() => new THREE.TextureLoader().loadAsync(`${ART}env.jpg`).then((x) => ((x.colorSpace = THREE.SRGBColorSpace), x)))
    .catch(() => null);
  const env = pano ? pmrem.fromEquirectangular(pano).texture : pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pano?.dispose();
  pmrem.dispose();
  return env;
}

/** The room as Blender baked it: its unlit meshes (KHR_materials_unlit) hold their light already, so they skip the tone
 *  mapping. The chairs stay PBR, lit by env.hdr like the bodies. */
function unlit(root: THREE.Object3D): THREE.Object3D {
  root.traverse((o) => {
    if (!(o instanceof THREE.Mesh) || !(o.material instanceof THREE.MeshBasicMaterial)) return;
    o.material.toneMapped = false;
    o.castShadow = !inside(o, "static_outside");   // the street does not shade the room
  });
  return root;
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
    const R = 0.34, H = 0.6, f = 0.06, p = [new THREE.Vector2(0, 0)];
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
    for (const x of [-0.095, 0.095]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.062, 0.01, 8, 32), rim);
      ring.position.set(x, 0.648, 0.33);
      glasses.add(ring);
    }
    root.add(main, glasses);
  }
  const hand = root.getObjectByName("hand") ?? null;   // one mitten at the origin: each body gets two, posed
  hand?.removeFromParent();
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(main), size = box.getSize(new V()), s = size.x * 0.56;
  const face = new DecalGeometry(main, new V(0, box.min.y + size.y * 0.62, box.max.z), new THREE.Euler(), new V(s, s, size.z * 0.6));
  return { root, face, top: box.max.y, width: size.x, hand };
}

/** A box room for while room.glb is not there: the floor, two walls, a desk and a chair at each seat (chair_<id>), the
 *  counter and its dais, and the screen (remote_screen). */
function standInRoom(layout: Layout): THREE.Object3D {
  const g = new THREE.Group();
  const mat = (color: string) => new THREE.MeshStandardMaterial({ color, roughness: 0.9 });
  const box = (w: number, h: number, d: number, color: string, at: THREE.Vector3, yaw = 0, name = "") => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color));
    m.position.copy(at);
    m.rotation.y = yaw;
    m.name = name;
    g.add(m);
    return m;
  };
  box(16, 0.02, 11, "#e4d3bd", new V(0, -0.01, 0.5));
  box(16, 4, 0.1, "#f3efe8", new V(0, 2, -5.05));
  box(0.1, 4, 11, "#e8d9c8", new V(-8.05, 2, 0.5));
  for (const s of layout.seats) {
    const at = new V().fromArray(s.pos), fwd = new V(Math.sin(s.rot_y), 0, Math.cos(s.rot_y));
    // a sitter has its desk in front; one who stands has it behind
    const top = s.pose === "stand" ? 1.05 : 0.75, desk = at.clone().addScaledVector(fwd, s.pose === "stand" ? -0.6 : 0.66).setY(top / 2);
    box(1.3, top, 0.7, "#b98a5e", desk, s.rot_y);
    if (s.pose !== "stand") box(0.52, at.y, 0.5, s.pose === "armchair" ? "#d0694a" : "#55555a", at.clone().setY(at.y / 2), s.rot_y, `chair_${s.id}`);
  }
  const ken = new V().fromArray(layout.ken.pos), tray = new V().fromArray(layout.tray);
  const dais = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, ken.y, 64), mat("#1b2444"));
  dais.position.copy(ken.clone().add(tray).multiplyScalar(0.5).setY(ken.y / 2));
  g.add(dais);
  const toTray = tray.clone().sub(ken).setY(0);
  box(1.9, tray.y - ken.y, 0.32, "#222c50", tray.clone().setY((tray.y + ken.y) / 2), Math.atan2(toTray.x, toTray.z));
  const r = layout.remote_screen, plane = new THREE.PlaneGeometry(r.w, r.h), uv = plane.attributes.uv!;
  for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));   // glTF's UVs, as in room.glb
  const screen = new THREE.Mesh(plane, mat("#151820"));
  screen.name = "remote_screen";
  screen.position.fromArray(r.pos);
  screen.lookAt(new V().fromArray(layout.camera.pos).setY(r.pos[1]));
  g.add(screen);
  return g;
}
