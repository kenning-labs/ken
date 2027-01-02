// One frame of the app on the sample data (sample.json), as text, in OpenTUI's test renderer:
//   bun frame.tsx W H [key...]
// keys: j k y n d x z ? space tab esc enter bs (backspace) up down pgup pgdn, type:<text> (_ types a space), wait (1 s); a state first: @empty (a new Ken),
// @connecting, @signin, @signedout, @expired, @nobrowser (sign-in when no browser opens), @offline (the reads fail),
// @none (no Ken found), @ask (the owner's token: Ask answers at once, from sample.json turns.answers by the words;
// other words: Ken refuses the POST), @asking (Ask: a turn that works until esc stops it)
import { createTestRenderer } from "@opentui/core/testing"
import { createRoot } from "@opentui/react"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Ken, Ui } from "./data.ts"

process.env.KEN_NOW ??= "2027-01-01T14:20"
process.env.KEN_STILL = "1"
process.env.KEN_HOME = mkdtempSync(join(tmpdir(), "ken-frame-"))          // the tone file goes here, never into ~/.ken
const { App, refresh } = await import("./ken.tsx")
const sample = await Bun.file(`${import.meta.dir}/sample.json`).json()
const [w, h, ...keys] = process.argv.slice(2)
const state = keys[0]?.startsWith("@") ? keys.shift()! : ""
const link = "https://api.kenninglabs.com/authorize?response_type=code&client_id=7f3c9a&code_challenge=Hq2x&state=4b1e"
let offline = false
const fake: Ken = {
  call: async (tool) => {
    if (offline) throw new Error("offline")
    return (state === "@empty" ? sample.empty[tool] : undefined) ?? sample[tool] ?? { outcome: "applied" }
  },
  ...(["@ask", "@asking"].includes(state) ? { turns: async (path: string, body?: any) => (path.endsWith("/stop") ? sample.turns.stopped
    : state === "@asking" ? sample.turns.working : sample.turns.answers[body?.text]
    ?? (() => { throw Object.assign(new Error("Ask needs a model: set llm in config.yaml"), { said: true }) })()) } : {}),
}
const connect = async (ui: Ui): Promise<Ken> => {
  if (["@signin", "@signedout", "@expired", "@nobrowser"].includes(state)) ui.screen(state === "@nobrowser" ? "signin" : state.slice(1) as any, link)
  if (state === "@none") ui.screen("none")
  return ["", "@empty", "@offline", "@ask", "@asking"].includes(state) ? fake : new Promise(() => {})          // the other states never connect
}
const t = await createTestRenderer({ width: Number(w ?? 90), height: Number(h ?? 30) })
createRoot(t.renderer).render(<App connect={connect} open={async () => state !== "@nobrowser"} />)
await Bun.sleep(150)
await t.renderOnce()
if (state === "@offline") { offline = true; await refresh() }
const press = (k: string) => {
  const named: Record<string, string> = { enter: "\r", esc: "\x1b", tab: "\t", space: " ", bs: "\x7f", up: "ARROW_UP", down: "ARROW_DOWN", pgup: "\x1b[5~", pgdn: "\x1b[6~" }
  t.mockInput.pressKey((named[k] ?? k) as any)
}
for (const k of keys) {
  if (k === "wait") await Bun.sleep(1000)
  else if (k.startsWith("type:")) for (const c of k.slice(5).replaceAll("_", " ")) { press(c); await Bun.sleep(5) }
  else press(k)
  await Bun.sleep(60)
  await t.renderOnce()
}
await Bun.sleep(60)
await t.renderOnce()
const rows = t.captureCharFrame().split("\n"), cur = t.renderer.getCursorState()          // the terminal's cursor: █
if (cur.visible) rows[cur.y - 1] = [...rows[cur.y - 1]].map((ch, x) => (x === cur.x - 1 ? "█" : ch)).join("")
console.log(rows.join("\n").replace(/ +$/gm, ""))
rmSync(process.env.KEN_HOME, { recursive: true, force: true })
process.exit(0)
