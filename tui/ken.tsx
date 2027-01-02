// The Ken terminal app: a console (the cards that wait, today, the next 7 days, what your agents did) and a chat with
// Ken, on one state. The screens, the copy, the keys and the motion follow the approved preview ("Ken TUI preview").
//   bun ken.tsx      (or the compiled `ken-tui`; `ken` with no arguments on a terminal starts it)      ctrl+c quits
//   ken-tui call <tool> '<json args>'      one MCP call to the Ken that data.ts where() finds, no screen (callCli)
import { createCliRenderer, RGBA, StyledText, type TextChunk, TextAttributes } from "@opentui/core"
import { createRoot, useKeyboard, usePaste, useRenderer, useTerminalDimensions } from "@opentui/react"
import { memo, useEffect, useState } from "react"
import { type Act, type Card, type Ken, type Task, type Ui, ago, callCli, card as cardOf, date, hhmm, load, long, session, short, source, SOURCE, task as taskOf, tone } from "./data.ts"

// ---- colours: the terminal's own ink and background; the accent, the red and the agents' five tones from the preview ----
// dim: the terminal's own dim on dark; a grey on light, where the terminal's dim falls under 4.5:1
const DARK = { acc: "#7d9beb", red: "#ff6b5e", band: "#1e1e22", glow: "#1e2436", ink: "#ececef", dim: "", t: ["#8fbf89", "#79bfc1", "#e9c47c", "#c197c3", "#a6adb8"] }
const LIGHT = { acc: "#2751b8", red: "#c4281c", band: "#ebebef", glow: "#dde3f3", ink: "#1d1d1f", dim: "#5f5f67", t: ["#3d6e3e", "#2f6f72", "#87600f", "#86598a", "#596070"] }
let T = DARK

// ---- Ken's eye, drawn with half blocks ----
const EYE: Record<string, string[]> = {          // B the lid, o the white of the eye, W the pupil
  open: ["...BBBB...", ".BBooooBB.", "BoooWWoooB", "BoooWWoooB", ".BBooooBB.", "...BBBB..."],
  half: ["..........", "..........", ".BBBBBBBB.", "BoooWWoooB", ".BBooooBB.", "...BBBB..."],
  closed: ["..........", "..........", "B........B", ".BBBBBBBB.", "..........", ".........."],
  left: ["...BBBB...", ".BBooooBB.", "BoWWoooooB", "BoWWoooooB", ".BBooooBB.", "...BBBB..."],
  right: ["...BBBB...", ".BBooooBB.", "BoooooWWoB", "BoooooWWoB", ".BBooooBB.", "...BBBB..."],
  down: ["...BBBB...", ".BBooooBB.", "BooooooooB", "BoooWWoooB", ".BBoWWoBB.", "...BBBB..."],
  glad: ["..........", "...BBBB...", ".BB....BB.", "B........B", "..........", ".........."],
}
const fx = { wake: 0, glad: 0, look: 0, glance: 0 }          // until when each look of the eye lasts
const fresh = (x: { born?: number }) => !!x.born && Date.now() - x.born < 2000
const tc = (who: string) => (who === "Ken" ? "ab" : who === "you" ? "" : `c${tone(who)}`)          // each agent's own tone (data.ts tone); you in ink
const face = (who: string): P[][] => [[["▎", tc(who)]], [["▎", tc(who)]]]          // a thin bar in it, beside the two head lines of a card

// ---- a line is a list of parts: [text, class] or { px: [top, bottom] } ----
type P = [string, string?] | { px: [string, string] }
type L = P[]
const plen = (p: P) => ("px" in p ? 1 : [...p[0]].length)
const len = (ps: L) => ps.reduce((n, p) => n + plen(p), 0)
function cutParts(ps: L, w: number): L {
  const out: L = []
  let n = 0
  for (const p of ps) {
    const l = plen(p)
    if (n + l <= w) { out.push(p); n += l; continue }
    if (!("px" in p) && w > n) out.push([[...p[0]].slice(0, w - n).join(""), p[1]])
    break
  }
  return out
}
const spread = (l: L, r: L, w: number): L => (len(l) + len(r) + 1 <= w ? [...l, [" ".repeat(w - len(l) - len(r))], ...r] : cutParts(l, w))
const band = (ps: L, w: number, k = "band"): L => { const c = cutParts(ps, w).map((p): P => ("px" in p ? p : [p[0], `${p[1] || ""} ${k}`])); return [...c, [" ".repeat(Math.max(0, w - len(c))), k]] }
const words = (s: string, w: number) => s.split(" ").reduce((o: string[], word) => {
  const last = o[o.length - 1]
  if (last !== undefined && last.length + 1 + word.length <= w) o[o.length - 1] = last ? `${last} ${word}` : word
  else o.push(word)
  return o
}, [""]).filter((l, i) => l || i)
// a text as rows of w: each of its lines on rows of its own (blank lines: one empty row), and a list line ("- ", "1. ")
// or an indented one keeps its indent on the rows it wraps to
const wrap = (s: string, w: number) => s.split("\n").flatMap((line, i, all) => {
  if (!line.trim()) return i && all[i - 1].trim() ? [""] : []
  const lead = line.match(/^\s*(?:(?:[-*•]|\d+[.)])\s+)?/)![0], pad = " ".repeat(lead.length)
  const ws = words(line.slice(lead.length), Math.max(8, w - lead.length))
  return (ws.length ? ws : [""]).map((l, j) => (j ? pad : lead) + l)          // "- " alone (a draft): the row stays
})
// ---- Ken's words in Markdown (Ask answers): bold, `code`, code blocks, headings, lists and links are drawn; of any
// other mark only the words stay, so no Markdown ever shows raw. The rows count the visible characters only ----
const INLINE = /\\(?<esc>[\\`*_[\]()#+\-.!|>~])|(?<m>\*\*\*?|(?<!\w)__)(?<bold>.+?)\k<m>|`(?<code>[^`]+)`|!?\[(?<text>[^\]]*)\]\((?<url>[^)\s]+)\)|<(?<auto>https?:\/\/[^>\s]+)>|~~(?<strike>.+?)~~|(?<![\w*_\\])(?<e>[*_])(?![\s*_])(?<em>.+?)(?<![\s\\])\k<e>(?![\w*_])/g
function inline(s: string, k: string): L {          // *em* and ~~strike~~: plain words (no italic in this app)
  const out: L = []
  let at = 0
  for (const m of s.matchAll(INLINE)) {
    const g = m.groups!
    out.push([s.slice(at, m.index), k])
    at = m.index + m[0].length
    if (g.code) out.push([g.code, `${k} a`])
    else if (g.url) out.push(...(g.text && g.text !== g.url ? [...inline(g.text, k), [` (${g.url})`, k]] as L : [[g.url, k]] as L))
    else if (g.bold) out.push(...inline(g.bold, `${k} b`))
    else out.push(...(g.esc || g.auto ? [[g.esc || g.auto, k]] as L : inline(g.strike || g.em, k)))
  }
  return [...out, [s.slice(at), k]]
}
// parts as rows of w, broken at spaces, and a word longer than a row at the row's end. lead starts the first row, pad
// the others
function flow(ps: L, w: number, lead = "", pad = lead): L[] {
  const rows: [string, string][][] = [[]], room = () => Math.max(8, w - (rows.length > 1 ? pad : lead).length)
  const cells = ps.flatMap((p) => { const [t, c = ""] = p as [string, string?]; return [...t].map((ch): [string, string] => [ch, c]) })
  let word: [string, string][] = []
  for (const cell of [...cells, [" ", ""] as [string, string]]) {
    if (cell[0] !== " ") { word.push(cell); continue }
    while (word.length) {
      const row = rows[rows.length - 1], n = room()
      if (row.length + (row.length ? 1 : 0) + word.length <= n) {          // the space between two words of one style takes it
        row.push(...(row.length ? [[" ", row[row.length - 1][1] === word[0][1] ? word[0][1] : ""] as [string, string]] : []), ...word); word = []
      }
      else if (row.length) rows.push([])
      else { row.push(...word.slice(0, n)); word = word.slice(n); if (word.length) rows.push([]) }
    }
  }
  return rows.map((r, i) => r.reduce((o: L, [ch, k]) => { const l = o[o.length - 1] as [string, string]; if (o.length > 1 && l[1] === k) l[0] += ch; else o.push([ch, k]); return o }, [[i ? pad : lead]]))
}
function md(s: string, w: number, k = ""): L[] {
  const out: L[] = [], gap = () => { if (out.length && out[out.length - 1].length) out.push([]) }
  let fence = false
  for (let line of s.replace(/\s+$/, "").split("\n")) {
    line = line.trimEnd()
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue }
    if (fence) {          // a code line: on one row when it fits, with its own spaces; else broken at its spaces
      const lead = `  ${line.match(/^\s*/)![0]}`
      if (!line.trim()) gap()
      else out.push(...(lead.length + [...line.trim()].length <= w ? [[[lead], [line.trim(), `${k} a`]] as L] : flow([[line.trim(), `${k} a`]], w, lead, `${lead}  `)))
      continue
    }
    line = line.replace(/^(\s*>)+ ?/, "")          // a quote: its words
    if (!line.trim()) { gap(); continue }
    if (/^\s*([-*_])(\s*\1){2,}$/.test(line) || (line.includes("|") && /^[\s|:-]+$/.test(line))) continue          // a rule; a table's line under its head
    const h = line.match(/^\s*#{1,6}\s+(.*?)(\s+#+)?$/), row = line.match(/^\s*\|(.*)\|$/), li = line.match(/^(\s*)([-*+•]|\d+[.)])\s+(.*)$/)
    if (h) out.push(...flow(inline(h[1], `${k} b`), w))
    else if (row) out.push(...flow(inline(row[1].split("|").map((x) => x.trim()).join(" · "), k), w))          // a table row: its cells
    else if (li) { const lead = `${li[1]}${/\d/.test(li[2]) ? `${li[2].slice(0, -1)}.` : "•"} `; out.push(...flow(inline(li[3], k), w, lead, " ".repeat(lead.length))) }
    else { const lead = line.match(/^\s*/)![0]; out.push(...flow(inline(line.trim(), k), w, lead)) }
  }
  return out
}
const cut = (t: string, w: number) => (t.length <= w ? t : t.slice(0, Math.max(1, w - 1)).trimEnd() + "…")
const keys = (pairs: string[][]): L => pairs.flatMap(([k, v], i): L => [[i ? "   " : ""], [k, "b"], [` ${v}`, "d"]])
const fitKeys = (pairs: string[][], w: number) => { let p = pairs; while (p.length > 1 && len(keys(p)) > w) p = p.slice(0, -1); return keys(p) }
const stack = (H: number, top: L[], bottom: L[]) => [...top, ...Array(Math.max(0, H - top.length - bottom.length)).fill([]), ...bottom]
function box(lines: L[], bw: number, k = "d"): L[] {
  const iw = bw - 4
  return [[[`╭${"─".repeat(bw - 2)}╮`, k]], ...lines.map((l): L => { const c = cutParts(l, iw); return [["│ ", k], ...c, [" ".repeat(Math.max(0, iw - len(c)))], [" │", k]] }), [[`╰${"─".repeat(bw - 2)}╯`, k]]]
}
// a text input: a box in the accent, "› ", the last rows of the text, then the caret: a "cur" cell, where App puts the
// terminal's own cursor. With no text, the hint, dim. One row: the end of the text
function field(text: string, hint: string, w: number, rows: number): L[] {
  const ls = rows > 1 ? wrap(text, w - 7).slice(-rows) : [text.slice(-(w - 7))]
  return box((ls.length ? ls : [""]).map((l, i, all): L => [[i ? "  " : "› ", "a"], [l],
    ...(i === all.length - 1 ? [[" ", "cur"], ...(text ? [] : [[hint, "d"]])] as L : [])]), w, "a")
}
function cardLines(c: Card, iw: number, mode: string) {          // mode: "pane" (the details pane), "discuss" (your words go to Ken), "ask" (Ken asks in the chat)
  const f = face(c.from), q = wrap(c.q, iw - 2)
  const lines: L[] = [spread([...f[0], [" "], [c.from, tc(c.from)], [` · ${c.tag}`, "d"]], [[c.at, "d"]], iw), [...f[1], [" "], [q[0], "b"]], ...q.slice(1).map((l): L => [["  "], [l, "b"]]), []]
  if (c.now && c.prop && iw < 50) lines.push([["Now", "d"]], ...wrap(c.now, iw).map((l): L => [[l]]), [["Proposed", "d"]], ...wrap(c.prop, iw).map((l): L => [[l, "b"]]))
  else if (c.now && c.prop) {
    const cw = Math.floor((iw - 4) / 2), a = wrap(c.now, cw), b = wrap(c.prop, cw)
    lines.push([["Now".padEnd(cw), "d"], ["  → ", "d"], ["Proposed", "d"]])
    for (let i = 0; i < Math.max(a.length, b.length); i++) lines.push([[(a[i] || "").padEnd(cw)], ["    "], [b[i] || "", "b"]])
  } else if (c.prop) { lines.push([["Proposed", "d"]]); wrap(c.prop, iw).forEach((l) => lines.push([[l, "b"]])) }
  ;(c.fields || []).forEach(([k, v]) => wrap(v, iw - 10).forEach((l, i) => lines.push([[(i ? "" : k).padEnd(10), "d"], [l]])))
  if (c.why || c.src) lines.push([], ...(c.why ? wrap(c.why, iw) : []).map((l): L => [[l, "d"]]), ...(c.src ? wrap(`from ${c.src}`, iw) : []).map((l): L => [[l, "d"]]))
  lines.push([])
  if (mode === "discuss") lines.push([["Your words go to Ken with this card; the card stays until you answer it.", "d"]])
  else if (mode === "ask") lines.push([["y", "b"], [` ${c.yes}`], ["   n", "b"], [` ${c.no}`]])
  lines.push(...wrap(`If yes: ${c.ifYes}. If no: ${c.ifNo}.`, iw).map((l): L => [[l, "d"]]))
  return lines
}
const cardBox = (c: Card, w: number, mode: string) => box(cardLines(c, Math.min(w, 76) - 4, mode), Math.min(w, 76))
const late = (t: Task) => !t.done && t.late !== undefined
const lateText = (t: Task) => (t.late ? `${t.late} day${t.late > 1 ? "s" : ""} late` : "late")
const taskLines = (t: Task, w: number) => [[[t.done ? "✓ " : "", "d"], [t.title, t.done ? "d" : "b"]], [], ...[[t.due ? "Deadline" : "Slot", t.day === 99 ? "no date"
  : t.due ? `${long(t.day)}${late(t) ? `, ${lateText(t)}` : ""}` : `${long(t.day)} ${t.time}, ${t.min} min`], ["Project", t.project], ["Owner", t.owner || "you"],
  ...(t.from ? [["From", t.from]] : []), ...(t.last ? [["Last", t.last]] : [])].flatMap(([k, v]) => wrap(v, w - 10).map((l, i): L => [[(i ? "" : k).padEnd(10), "d"], [l, k === "Deadline" && late(t) ? "r" : ""]]))] as L[]
// done asks "what came of it?" only when the answer can change something: another person or an agent owns it, an
// agent added it, or it has a deadline. tasks() has no field for a person it only names, so that one does not ask
const whyAsk = (t: Task) => (t.owner ? `${t.owner} owns it` : t.added ? `${t.added} added it` : t.deadline ? "it had a deadline" : "")
function taskLine(t: Task, today: boolean, on: boolean, w: number): L {          // today: the Today list, where a time alone is enough
  const when = late(t) ? `! ${t.late ? `${t.late}d ` : ""}late` : t.day === 99 ? "no date" : t.due ? (today ? "due" : `due ${short(t.day)}`) : today ? t.time! : `${short(t.day)} ${t.time}`
  const cw = today ? 10 : 12, mark: L = t.done ? [["✓ ", "d"]] : t.agent ? [["▎", tc(t.owner!)], [" "]] : [["  "]]
  return [[on ? "› " : "  ", "a"], ...mark, [when.padEnd(cw), late(t) ? "r" : "d"], [cut(t.title, w - 4 - cw), on ? "b" : t.done ? "d" : ""]]
}
const order = (a: Task, b: Task) => a.day - b.day || (a.time || "").localeCompare(b.time || "")
const todayOf = (ts: Task[]) => ts.filter((t) => late(t) || t.day === 0).sort((a, b) => +late(b) - +late(a) || +!!b.due - +!!a.due || order(a, b))
const weekOf = (ts: Task[]) => ts.filter((t) => !t.done && t.day >= 1 && t.day <= 7).sort(order)

// ---- state: the console and the chat share it ----
// An answer, a "done" or a "drop" waits 5 s before it is sent: z takes it back until then (the engine has no undo). On
// quit, what still waits is sent. note: what came of a done commitment, or why it was dropped
type Op = { kind: "answer" | "done" | "drop"; id: string; yes?: boolean; label: string; note?: string; timer?: ReturnType<typeof setTimeout>; sent?: Promise<void> }
// src: dim lines under a block (where an answer comes from; what Ken wrote in an Ask turn)
type Block = { kind: string; text?: string; title?: string; rows?: Task[]; note?: string; src?: string[]; card?: Card; you?: string; answer?: string; dim?: number; born?: number }
// close: the one-line question when you close a commitment (x, ⌫); about: the commitment you discuss in the chat (d)
const blank = () => ({ tasks: [] as Task[], cards: [] as Card[], lately: [] as Act[], ops: [] as Op[], view: "console", sel: 0, msg: "",
  close: null as { kind: "done" | "drop"; task: Task; text: string } | null, about: null as Task | null,
  chat: [] as Block[], draft: "", card: null as Card | null, ask: null as Card | null, looking: false, screen: "connecting" as string | null,
  turn: null as { step: string; stop: boolean } | null,          // an Ask turn at work: its step now; esc asked to stop it
  offline: "", note: "", scroll: 0, leaving: null as any, synced: "", url: "", link: "", failed: false })
let S = blank(), eye = "open", ken: Ken | null = null, redraw = () => {}
const WAIT = 5000
const waiting = (kind: string, id: string) => S.ops.some((o) => o.kind === kind && o.id === id)
const cards = () => S.cards.filter((c) => !waiting("answer", c.id))
const tasks = () => S.tasks.filter((t) => !waiting("drop", t.id)).map((t) => (waiting("done", t.id) ? { ...t, done: true } : t))
function rows() {
  const sec = (head: L, items: any[], none?: string) => [{ head }, ...(items.length ? items : [{ none }]), { blank: 1 }]
  const leaving = S.leaving && Date.now() - S.leaving.at < 900 ? S.leaving : null, cs: any[] = cards().map((card) => ({ card }))
  if (leaving) cs.splice(leaving.idx, 0, { leaving })
  return [
    ...(cs.length ? sec([["Waits for you", "b"], [`  ${cards().length}`, "d"]], cs) : [{ head: [["Nothing waits for you.", "b"]] }, { blank: 1 }]),
    ...sec([["Today", "b"], [`  ${date(0)}`, "d"]], todayOf(tasks()).map((task) => ({ task, today: 1 })), "Nothing planned."),
    ...sec([["Next 7 days", "b"]], weekOf(tasks()).map((task) => ({ task })), "Nothing in the next 7 days."),
    ...(S.lately.length ? sec([["Lately", "b"], ["  written with no card", "d"]], S.lately.slice(0, 2).map((act) => ({ act }))) : []),
  ].slice(0, -1) as any[]
}
function current() {
  const rs = rows(), items: number[] = []
  rs.forEach((r, i) => { if (r.card || r.task) items.push(i) })
  S.sel = Math.max(0, Math.min(S.sel, items.length - 1))
  const cur = items.length ? items[S.sel] : -1, here = rs[cur] || {}
  return { rs, items, cur, card: (here.card || null) as Card | null, task: (here.task || null) as Task | null }
}

// ---- screens ----
function header(W: number, text?: L[], tabs = true): L[] {
  const E = EYE[eye], inner = W - 4, out: L[] = []
  text = text || [[["ken", "b"]], S.offline ? [[`offline since ${S.offline}`, "r"], [" · retrying", "d"]] : [[`${date(0)} · synced ${S.synced}`, "d"]], []]
  const t: L = tabs ? [["console", S.view === "console" ? "ab" : "d"], ["  "], ["chat", S.view === "chat" ? "ab" : "d"]] : []
  for (let r = 0; r < 3; r++) {
    const cells: L = []
    for (let x = 0; x < E[0].length; x++) { const a = E[2 * r][x], b = E[2 * r + 1][x]; cells.push(a === "." && b === "." ? [" "] : { px: [a, b] }) }
    const left: L = [...cells, ["   "], ...(text[r] || [])]
    out.push(r ? cutParts(left, inner) : spread(left, t, inner))
  }
  return out
}
function msgLine(): L {
  const m = S.msg, k = m.slice(0, 2), cls = ({ "✓ ": "a", "✗ ": "r", "● ": "a" } as Record<string, string>)[k]
  if (!m) return []
  if (!cls) return [[m, "d"]]
  return [[k, cls], [m.slice(2), k === "✗ " ? "r" : ""], ...(k === "✓ " && S.ops.some((o) => !o.sent) ? [["   z", "b"], [" undo", "d"]] as L : [])]
}
function paneOf(card: Card | null, task: Task | null, w: number): { body: L[]; keys: string[][] } {          // the details of the selected row, and its keys
  const c = S.close
  if (c) {
    const done = c.kind === "done"
    return { body: [[[done ? "Done: " : "Drop "], [`"${c.task.title}"`, "b"], [done ? "" : "?"]], [], [[done ? "What came of it?" : "Why?"], ["  enter to skip", "d"]],
      ...field(c.text, done ? "sent, a date moved, a new step…" : "not needed, done elsewhere…", w, 1), [],
      ...wrap(done ? `Ken asks because ${whyAsk(c.task)}. Your note can add the next step or change a date or a person.` : "Ken keeps the reason with the commitment.", w).map((l): L => [[l, "d"]])],
      keys: [["enter", done ? "done" : "drop"], ["esc", done ? "cancel" : "keep it"]] }
  }
  if (card) return { body: cardLines(card, w, "pane"), keys: [["y", card.yes], ["n", card.no], ["d", "discuss"]] }
  if (task) return { body: taskLines(task, w), keys: task.done ? (waiting("done", task.id) ? [["x", "open again"]] : []) : [["x", "done"], ["⌫", "drop"], ["d", "discuss"]] }
  return { body: [[["Nothing to show.", "d"]]], keys: [] }
}
function consoleScreen(W: number, H: number) {
  const hd = header(W), inner = W - 4
  const { rs, cur, card, task } = current()
  // the details of the selected row, always in one place: wide, the right column from the top; narrow, a block at the
  // bottom. Only the content follows the cursor. One footer line: the keys of the row, then the two global ones
  const wide = W >= 88, paneW = wide ? Math.min(56, Math.max(38, Math.floor(inner * 0.45))) : inner - 2, listW = wide ? inner - paneW - 3 : inner
  const p = paneOf(card, task, paneW), rk = p.keys.flatMap(([k, v], i): L => [[i ? "   " : ""], [k, "b"], [` ${v}`]])
  const gk: L = S.close ? [] : [[rk.length ? "   ·   " : "", "d"], ["tab", "d"], [" chat   ", "d"], ["?", "d"], [" keys", "d"]]          // an open line takes tab and ? as text
  const foot = [...(S.msg ? [msgLine()] : []), len([...rk, ...gk]) <= inner ? [...rk, ...gk] : rk.length ? rk : gk]
  const room = Math.max(4, H - 1 - hd.length - foot.length)
  if (!cards().length && !S.tasks.length)
    return stack(H, [...hd, [], [["Ken is empty.", "b"]], [], [["Press tab and tell Ken what you are working on.", "d"]], [["Cards from your agents wait here.", "d"]]], foot)
  const paneH = wide ? room : Math.min(10, Math.max(7, Math.floor(room * 0.4))), bodyH = paneH - (wide ? 0 : 1)
  const pb = p.body.slice(0, bodyH)
  if (p.body.length > bodyH) pb[bodyH - 1] = [["…", "d"]]
  const pane: L[] = [...(wide ? [] : [[["─".repeat(inner), "d"]] as L]), ...pb.map((l): L => (wide ? l : [["  "], ...l])), ...Array(Math.max(0, bodyH - pb.length)).fill([])]
  const listH = wide ? room : room - pane.length
  const lines: L[] = []
  let curLine = 0
  const tight = rs.length > listH          // short of room: drop the gaps between sections
  rs.forEach((r, i) => {
    const on = i === cur
    if (on) curLine = lines.length
    if (r.head) lines.push(r.head)
    else if (r.blank) { if (!tight) lines.push([]) }
    else if (r.none) lines.push([["    "], [r.none, "d"]])
    else if (r.act) { const l: L = [["  "], [r.act.at, "d"], ["  "], [r.act.who.padEnd(10), tc(r.act.who)], [cut(r.act.text, listW - 19)]]; lines.push(fresh(r.act) ? band(l, listW, "glow") : l) }
    else if (r.leaving) lines.push([["  "], ["▎", tc(r.leaving.card.from)], [" "], [cut(`✓ ${r.leaving.text}`, listW - 4), "a"]])
    else if (r.card) {          // one row: the question on the left, who asks and when on the right; the rest is in the pane
      const c = r.card, k = on ? "band" : fresh(c) ? "glow" : "", meta = `${c.from} ${c.at}`
      const l = spread([[on ? "› " : "  ", "a"], ["▎", tc(c.from)], [" "], [cut(c.row, listW - 6 - meta.length), on ? "b" : ""]], [[meta, "d"]], listW)
      lines.push(k ? band(l, listW, k) : l)
    } else lines.push(on ? band(taskLine(r.task, r.today, on, listW), listW) : taskLine(r.task, r.today, on, listW))
  })
  const top = Math.max(0, Math.min(curLine - Math.floor(listH / 3), lines.length - listH))
  const shown = lines.slice(top, top + listH)
  if (top > 0) shown[0] = [["  ↑ more above", "d"]]
  if (top + listH < lines.length) shown[shown.length - 1] = [["  ↓ more below", "d"]]
  const body: L[] = []
  if (wide) for (let i = 0; i < room; i++) { const l = cutParts(shown[i] || [], listW); body.push([...l, [" ".repeat(Math.max(0, listW - len(l)))], [" │ ", "d"], ...(pane[i] || [])]) }
  else body.push(...shown, ...Array(Math.max(0, listH - shown.length)).fill([]), ...pane)
  return [...hd, [], ...body, ...foot]
}
function draw(b: Block, w: number): L[] {
  const body = (s: string, c: string) => wrap(s, w - 3).map((l): L => [["   "], [l, c]])
  const twig = (ls: L[]) => ls.map((l, i): L => [[i ? "     " : "   └ ", "d"], ...l])
  const tree = (s: string, c: string) => twig(wrap(s, w - 5).map((l): L => [[l, c]]))
  const head = (t: string) => wrap(t, w - 2).map((l, i): L => [[i ? " " : "•", "a"], [` ${l}`, "b"]])
  const list = (ts: Task[]) => ts.map((t): L => [[" "], ...taskLine(t, false, false, w - 1)])
  const src = (b.src || []).flatMap((s) => tree(s, "d"))
  if (b.kind === "you") return wrap(b.text!, w - 4).map((l, i) => band([[i ? "   " : " › ", "d"], [l]], w))
  if (b.kind === "ken") return [...head(b.title!), ...list(b.rows!), ...(b.note ? tree(b.note, "d") : [])]
  if (b.kind === "answer") return [...head(b.title!), ...src]
  if (b.kind === "card") return [[["•", "d"], [" "], [b.card!.from, tc(b.card!.from)], [` · ${b.card!.tag}`, "d"]], ...body(b.card!.row, "d"), ...(b.you ? [[["   › ", "d"], [cut(b.you, w - 5)]] as L] : []), ...twig(md(b.answer!, w - 5)), ...src]
  if (b.kind === "error") return [...md(b.text!, w - 2).map((l, i): L => [[i ? "  " : "✗ ", "r"], ...l]), ...src]
  return [...md(b.text!, w - 2, b.dim ? "d" : "").map((l, i): L => [[i ? "  " : "• ", i ? "" : "a"], ...l]), ...src]          // Ken's words
}
const placeholder = () => (S.card ? "Your words about this card" : S.about ? `Your words about "${cut(S.about.title, 30)}"` : S.ask ? "Press y or n, or type" : "Tell Ken something, or ask")
function chatScreen(W: number, H: number) {
  const hd = header(W), w = W - 4, inp = field(S.draft, placeholder(), w, 4), room = Math.max(3, H - 3 - hd.length - inp.length), lines: L[] = []
  const bs = S.chat.length || S.card || S.about || S.ask ? S.chat : [{ kind: "say", dim: 1, text: "Talk to Ken in plain words. Try: remind me to call the bank on monday · when is my dentist appointment · who is artem · how do I connect codex" }]
  bs.forEach((b, i) => { if (i) lines.push([]); lines.push(...reveal(draw(b, w), b.born)) })
  const prompt = S.card ? cardBox(S.card, w, "discuss")
    : S.about ? box([...taskLines(S.about, Math.min(w, 76) - 4), [], ...wrap("Move it, split it, hand it to an agent: Ken acts on your words.", Math.min(w, 76) - 4).map((l): L => [[l, "d"]])], Math.min(w, 76))
    : S.ask ? cardBox(S.ask, w, "ask") : null
  if (prompt) { if (lines.length) lines.push([]); lines.push(...prompt) }
  if (S.looking) lines.push([], [["◆ ", "a"], [`${S.turn?.step || "Ken is looking"}…`, "d"]])          // an Ask turn: its step now
  S.scroll = Math.min(S.scroll, Math.max(0, lines.length - room))
  const end = lines.length - S.scroll, shown = lines.slice(Math.max(0, end - room), end)
  if (end > room) shown[0] = [["  ↑ earlier · pgup", "d"]]
  if (S.scroll) shown[shown.length - 1] = [["  ↓ newer · pgdn", "d"]]
  const pairs = S.turn ? [["esc", "stop"], ["tab", "console"]] : S.card ? [["enter", "send to Ken"], ["esc", "back to the card list"]] : S.about ? [["enter", "send"], ["esc", "back to the console"]] : S.ask && !S.draft ? [["y n", "answer"], ["enter", "send"], ["tab", "console"]] : [["enter", "send"], ["tab", "console"]]
  return [...hd, [], ...Array(Math.max(0, room - shown.length)).fill([]), ...shown, S.note ? [["● ", "a"], [S.note, "d"]] : [], ...inp, fitKeys(pairs, w)]
}
function reveal(ls: L[], born?: number) {          // Ken's reply streams in at 250 characters a second
  if (!born || still) return ls
  let left = Math.floor((Date.now() - born) / 4)
  const out: L[] = []
  for (const l of ls) { if (left <= 0) break; out.push(cutParts(l, left)); left -= len(l) }
  return out
}
function signinScreen(W: number, H: number) {
  const top = [...header(W, [[["ken", "b"]], [["Sign in to your Ken.", "d"]], []], false), []]
  if (S.screen === "signedin") return stack(H, [...top, ...wrap("Signed in. This terminal can act as you: it answers cards and adds commitments. Remove it any time in Settings.", W - 6).map((l, i): L => [[i ? "  " : "✓ ", "a"], [l]])], [keys([["ctrl+c", "quit"]])])
  const said = (s: string, c = "") => wrap(s, W - 4).map((l): L => [[l, c]])
  const warn: L[] = S.screen === "expired" ? [...said("✗ Not signed in: the sign-in ended before you approved it.", "r"), []]
    : S.screen === "signedout" ? [...said("✗ Ken signed this terminal out: its access was removed in Settings.", "r"), []] : []
  const link: L[] = S.link ? [...said("No browser opened. Open this link, then click Approve there:"), ...(S.link.match(new RegExp(`.{1,${W - 4}}`, "g")) || []).map((l): L => [[l, "a"]])]
    : len([["Your browser opened. Click Approve there. That is all."]]) <= W - 4 ? [[["Your browser opened. Click "], ["Approve", "b"], [" there. That is all."]]]
    : said("Your browser opened. Click Approve there. That is all.")
  const body = S.screen === "expired" ? warn : [...warn, ...link, [], [["◆ ", "a"], ["Waiting for you to approve…", "d"]]]
  return stack(H, [...top, ...body], [fitKeys(S.screen === "expired" ? [["enter", "sign in again"], ["ctrl+c", "quit"]] : [["enter", "open the browser again"], ["ctrl+c", "quit"]], W - 4)])
}
function noneScreen(W: number, H: number) {          // no local engine, no KEN_URL, no sign-in, no Ken at KEN_URL: how to get one
  const said = (s: string, c = "") => wrap(s, W - 4).map((l): L => [[l, c]])
  return stack(H, [...header(W, [[["ken", "b"]], [["No Ken found.", "d"]], []], false), [],
    ...said("On the Mac that runs Ken, run:"), [["  "], ["ken init", "b"]], [],
    ...said("On another machine, run:"), [["  "], ["ken-net connect", "b"]], [], ...said("This app then finds Ken.", "d")],
  [keys([["ctrl+c", "quit"]])])
}
function helpScreen(W: number, H: number) {
  const row = (k: string, v: string): L => [["  "], [k.padEnd(12), "b"], [v, "d"]]
  return stack(H, [...header(W), [], [["Console", "b"]], row("↑ ↓  j k", "move"), row("y  n", "answer the card, as in the web app"), row("d", "discuss the card or the commitment in the chat"),
    row("x", "done; Ken asks what came of it when it matters"), row("⌫", "drop: Ken asks why"), row("z", "undo"), row("tab", "chat"), row("q", "quit"), [],
    [["Chat", "b"]], row("enter", "send"), row("y  n", "answer Ken's question, when it asks one"), row("pgup pgdn", "scroll"), row("tab", "console"), [],
    [["ctrl+c quits from anywhere.", "d"]]], [[], keys([["esc", "close"]])])
}
function screen(W: number, H: number): L[] {
  if (W < 50 || H < 16) return stack(H, [...Array(Math.floor(H / 2) - 1).fill([]), [["Make the window bigger.", "b"]], [[`Ken needs 50 × 16. This one is ${W} × ${H}.`, "d"]]], [])
  if (["signin", "signedin", "expired", "signedout"].includes(S.screen!)) return signinScreen(W, H)
  if (S.screen === "none") return noneScreen(W, H)
  if (S.screen === "connecting") return stack(H, header(W, [[["ken", "b"]], S.failed ? [["Cannot reach Ken", "r"], [" · retrying", "d"]] : [["Connecting to Ken…", "d"]], []], false), [keys([["ctrl+c", "quit"]])])
  if (S.screen === "help") return helpScreen(W, H)
  return (S.view === "console" ? consoleScreen : chatScreen)(W, H)
}

// ---- what the keys do ----
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const REFUSED = new Set(["forbidden", "no_such_card", "app_only", "secret_blocked", "invalid", "stale", "not_found", "no_task"])
function later(op: Op) { op.timer = setTimeout(() => void send(op), WAIT); S.ops.push(op) }
function send(op: Op) {
  clearTimeout(op.timer)
  return (op.sent ??= (async () => {
    let r: any = null
    const mine = { task_id: op.id, source: SOURCE, provenance: "user" }
    try {
      r = op.kind === "answer" ? await ken!.call("answer", { card_id: op.id, approved: op.yes })
        : op.kind === "drop" ? await ken!.call("discard_task", { ...mine, reason: op.note })
        : await ken!.call("complete_task", mine)
    } catch { /* offline: r stays null */ }
    S.ops = S.ops.filter((o) => o !== op)
    if (!r) { S.offline ||= hhmm(); S.msg = op.kind === "answer" ? "✗ Not sent: Ken is offline. The card is still here." : `✗ Not sent: Ken is offline. "${op.label}" is still open.` }
    else if (REFUSED.has(r.outcome)) S.msg = `✗ Not sent: ${String(r.text || r.outcome).replace(/\.$/, "")}.`
    else if (op.kind === "answer") S.cards = S.cards.filter((c) => c.id !== op.id)
    else if (op.kind === "drop") S.tasks = S.tasks.filter((t) => t.id !== op.id)
    else {
      S.tasks = S.tasks.map((t) => (t.id === op.id ? { ...t, done: true } : t))
      if (op.note) await noted(op)
    }
    redraw()
    void refresh()
  })())
}
// the note on a done commitment goes to Ken's reader as a report on it. The commitment is closed by now, so the text
// names it. Then a fresh read shows what Ken wrote from it
async function noted(op: Op) {
  const had = new Set(S.tasks.map((t) => t.id))
  S.msg = `✓ Done: "${op.label}". Ken reads your note…`
  redraw()
  let r: any = null
  try { r = await ken!.call("tell", { text: `I marked "${op.label}" done. ${op.note}`, source: SOURCE, provenance: "user", task_id: op.id }, 120_000) } catch {}
  await polling
  await refresh()
  const added = r?.result?.some((x: any) => x.tool === "add_task" && x.outcome === "task") && S.tasks.find((t) => !had.has(t.id))
  if (!r) { S.offline ||= hhmm(); S.msg = `✗ Done: "${op.label}". Your note was not sent: Ken is offline.` }
  else if (added) S.msg = `✓ Done. Ken added "${added.title}", ${added.day === 99 ? "no date" : long(added.day)}.`
  else S.msg = `✓ Done: "${op.label}". ${r.outcome === "no_model" ? "Ken has no model, so it did not read your note."
    : r.outcome === "queued" ? "Ken reads your note soon." : REFUSED.has(r.outcome) ? "Ken refused your note." : "Ken read your note."}`
}
function undo() {
  const op = [...S.ops].reverse().find((o) => !o.sent)
  if (!op) { S.msg = "Nothing to undo."; return }
  clearTimeout(op.timer)
  S.ops = S.ops.filter((o) => o !== op)
  Object.assign(S, { msg: "Undone.", leaving: null })
}
let quitting = false
async function quit() {          // what still waits is sent first (15 s at most), then the terminal is given back
  if (quitting) return
  quitting = true
  if (ken && S.ops.length) { S.msg = "Sending what waits…"; redraw(); await Promise.race([Promise.allSettled(S.ops.map(send)), Bun.sleep(15_000)]) }
  rend?.destroy()
  process.exit(0)
}
const toChat = (card: Card | null, about: Task | null = null) => { S.view = "chat"; S.card = card; S.about = about; S.scroll = 0; S.note = ""; if (card || about) S.draft = "" }
function answerCard(card: Card, i: number) {
  const shown = cards(), idx = shown.indexOf(card), text = card.did[i], last = shown.length === 1
  later({ kind: "answer", id: card.id, yes: i === 0, label: card.row })
  S.msg = `✓ ${last ? `${text} All clear.` : text}`
  S.leaving = { card, text, idx, at: Date.now() }
  fx.glad = Date.now() + (last ? 1600 : 900)
}
function conKey(k: string) {
  const { card, task, items } = current()
  if (S.close) {          // the one-line question when you close a commitment: enter sends, esc goes back
    const c = S.close
    if (k === "Escape") { S.close = null; S.msg = c.kind === "done" ? "Not done: nothing changed." : `"${c.task.title}" stays.` }
    else if (k === "Enter") {
      const note = c.text.trim().replace(/[.!?]$/, "")
      S.close = null
      later({ kind: c.kind, id: c.task.id, label: c.task.title, note })
      S.msg = c.kind === "done" ? `✓ Done: "${c.task.title}".` : `✓ Dropped "${c.task.title}"${note ? `: ${note}` : ""}.`
    } else if (k === "Backspace") c.text = c.text.slice(0, -1)
    else if (k.length === 1) c.text += k
    else return false
    return true
  }
  switch (k) {
    case "j": case "ArrowDown": S.sel = Math.min(items.length - 1, S.sel + 1); fx.glance = Date.now() + 450; break
    case "k": case "ArrowUp": S.sel = Math.max(0, S.sel - 1); fx.glance = Date.now() + 450; break
    case "Tab": toChat(null); break
    case "?": S.screen = "help"; break
    case "z": undo(); break
    case "q": void quit(); break
    case "x":
      if (!task) { S.msg = "Put the cursor on a commitment to mark it done."; break }
      if (task.done) {
        const op = S.ops.find((o) => o.kind === "done" && o.id === task.id && !o.sent)
        if (op) { clearTimeout(op.timer); S.ops = S.ops.filter((o) => o !== op); S.msg = `"${task.title}" is open again.` }
        else S.msg = "This one is done. Ken cannot open it again from here."
        break
      }
      if (whyAsk(task)) { S.close = { kind: "done", task, text: "" }; S.msg = ""; break }
      later({ kind: "done", id: task.id, label: task.title })
      S.msg = `✓ Done: "${task.title}".`
      break
    case "Backspace": case "Delete":
      if (!task) { S.msg = "Put the cursor on a commitment to drop it."; break }
      if (task.done) { S.msg = "This one is done already."; break }
      S.close = { kind: "drop", task, text: "" }; S.msg = ""; break
    case "y": case "n":
      if (!card) { S.msg = cards().length ? "Put the cursor on a card to answer it." : "Nothing waits for you."; break }
      answerCard(card, k === "y" ? 0 : 1); break
    case "d":
      if (card) toChat(card)
      else if (task) toChat(null, task)
      else S.msg = "Put the cursor on a card or a commitment first."
      break
    default:
      if (k.length !== 1) return false
      S.msg = "Press tab to talk to Ken."
  }
  return true
}

// ---- the chat. With the owner's token (the local engine) every message goes to Ask (asked, below). Ask is an
// owner-only HTTP route that an OAuth token cannot reach, so with any other token a question is answered from the MCP
// reads (who_is, find) with no model, and anything else goes to `tell`: Ken's reader of free text answers it and
// writes what it says, through cards where it must ----
const QUESTION = /\?\s*$|^(who|what|when|where|which|why|how|is|are|am|do|does|did|can|could|should|will|would|was|were|have|has)\b/i
const SECRET = /\b(password|passwd|api[ _-]?key)\b|\bsk-[a-z0-9-]{8,}/i
const REFUSE = "Ken refused this text: it holds a password or a key. Nothing was saved. Take the secret out, then send again."
const when = (t: Task) => (t.day === 99 ? "no date" : t.due ? `due ${long(t.day)}` : `${long(t.day)} at ${t.time}, ${t.min} min`)
function found(r: any): Block[] {
  const ts = (r.tasks || []).filter((t: any) => t.status !== "dropped").map((t: any) => taskOf(t, t.status === "done"))
  const b = r.beliefs?.[0], out: Block[] = []
  if (b) out.push({ kind: "answer", title: `${b.name}: ${b.note ?? JSON.stringify(b.fields)}`, src: [`from your records, updated ${ago(b.updated)}`] })
  if (ts.length === 1 && !b) out.push({ kind: "answer", title: `${ts[0].title}: ${when(ts[0])}.`, src: ts[0].from ? [`from ${ts[0].from}`] : [] })
  else if (ts.length) out.push({ kind: "ken", title: `${ts.length} commitment${ts.length > 1 ? "s" : ""} match`, rows: ts.slice(0, 5) })
  if (!out.length && r.events?.length) out.push({ kind: "answer", title: r.events[0].what, src: [ago(r.events[0].when)] })
  return out.length ? out : [{ kind: "say", text: "Ken found nothing for that." }]
}
async function reply(text: string, c: Card | null, about: Task | null): Promise<Block[]> {
  if (c) {          // discuss: your words go to Ken with the card; the card waits for your y or n
    const r = await ken!.call("tell", { text: `About the card "${c.row}" from ${c.from}: ${text}`, source: SOURCE, provenance: "user" }, 120_000)
    void refresh()
    return [{ kind: "card", card: c, you: text, answer: r.outcome === "secret_blocked" ? REFUSE : r.text || "Ken has no answer to that." }]
  }
  const who = !about && text.match(/^who(?:'s| is| are)\s+(.+?)[?.!\s]*$/i)          // about a commitment: all of it goes to tell
  if (who) {
    const r = await ken!.call("who_is", { name: who[1] })
    if (!r.known) return [{ kind: "say", text: `Ken has no record of ${who[1]}.${r.similar?.length ? ` Close: ${r.similar.join(", ")}.` : ""}` }]
    return [{ kind: "answer", title: `${r.name}: ${r.note ?? JSON.stringify(r.fields)}`, src: [`from ${[source(r.evidence), r.updated && ago(r.updated)].filter(Boolean).join(", ")}`] }]
  }
  if (!about && QUESTION.test(text)) return found(await ken!.call("find", { query: text }))
  const r = await ken!.call("tell", { text, source: SOURCE, provenance: "user", ...(about ? { task_id: about.id } : {}) }, 120_000)
  if (r.outcome === "secret_blocked") { S.draft = text; return [{ kind: "error", text: REFUSE }] }
  if (r.cards?.length) { const one = await ken!.call("card", { card_id: r.cards[0] }); if (one.status === "open") S.ask = cardOf(one) }
  void refresh()
  return r.text ? [{ kind: "say", text: r.text }] : []
}
// Ask (engine ask.py): a model loop over all of Ken's tools, as the owner. POST starts a turn, GET shows its steps so
// far and then the answer, stop ends it. One thread for this app, so Ken keeps the talk; a card's talk is its own
const THREAD = "tui", ASK_WAIT = 180_000
let wake = () => {}
const nap = () => new Promise<void>((r) => { wake = r; setTimeout(r, 1000) })
async function asked(text: string, c: Card | null, about: Task | null): Promise<Block[]> {
  const had = new Set(S.cards.map((x) => x.id)), end = Date.now() + ASK_WAIT, run = { step: "", stop: false }
  let t = await ken!.turns!("turns", c ? { text, card_id: c.id }          // a failed POST throws: the text goes back to the input
    : { text: about ? `About the commitment "${about.title}" (${about.id}): ${text}` : text, thread: THREAD })
  S.turn = run
  try {
    while (t.status === "working") {
      const late = Date.now() > end
      if (run.stop || late) { t = { ...(await ken!.turns!(`turns/${t.turn_id}/stop`, {})), late }; break }
      run.step = t.steps?.at(-1)?.title || ""
      redraw()
      await nap()
      if (!run.stop) t = await ken!.turns!(`turns/${t.turn_id}`).catch(() => t)          // a lost poll: again in a second
    }
  } catch { return [{ kind: "error", text: "Lost Ken while it answered. Look at what it did before you ask again." }] }
  finally { S.turn = null }
  if (t.steps?.some((s: any) => s.write)) {          // a write may have raised a card: the first new one asks here, y or n
    await polling
    await refresh()
    S.ask = S.cards.find((x) => !had.has(x.id)) || S.ask
  } else void refresh()
  return turnBlocks(t, c, text)
}
// the answer: its words (lead, then the paragraphs) and what it wrote
function turnBlocks(t: any, c: Card | null, you: string): Block[] {
  const src = (t.steps || []).filter((s: any) => s.write && s.text).map((s: any) => s.text)
  const text = t.late && t.status === "stopped" ? `Ken did not answer in ${ASK_WAIT / 60_000} minutes, so the app stopped it.`
    : [t.lead, ...(t.more || [])].filter(Boolean).join("\n\n")
  const kind = t.status === "done" || (t.status === "stopped" && !t.late) ? "say" : "error"
  return [c ? { kind: "card", card: c, you, answer: text, src } : { kind, text, src, dim: t.status === "stopped" ? 1 : 0 }]
}
async function submit() {
  const text = S.draft.trim(), c = S.card, about = S.about
  if (!text || S.looking) return
  S.draft = ""; S.scroll = 0
  if (SECRET.test(text)) { S.chat.push({ kind: "error", text: REFUSE }); S.draft = text; return }
  if (!c) S.chat.push({ kind: "you", text })
  Object.assign(S, { card: null, about: null, looking: true })
  redraw()
  let got: Block[]
  try { got = await (ken!.turns ? asked : reply)(text, c, about) } catch (e: any) {          // e.said: Ken answered, with why not
    got = [{ kind: "error", text: e?.said ? `Not sent: ${String(e.message).replace(/\.$/, "")}. Your text is still in the input.`
      : "Could not reach Ken: nothing was sent. Your text is still in the input. Press enter to try again." }]
    Object.assign(S, { draft: text, card: c, about, offline: e?.said ? S.offline : S.offline || hhmm() })
  }
  S.looking = false
  for (const b of got) S.chat.push({ ...b, born: Date.now() })
  redraw()
}
function chatKey(k: string) {
  if (k === "Escape" && S.turn) { if (!S.turn.stop) { Object.assign(S.turn, { stop: true, step: "Stopping" }); wake() } return true }
  if (k === "Escape" || k === "Tab") { Object.assign(S, { view: "console", scroll: 0, note: "" }); if (S.card || S.about) Object.assign(S, { card: null, about: null, draft: "" }); return true }
  if (S.ask && !S.draft && (k === "y" || k === "n")) {
    const c = S.ask, i = k === "y" ? 0 : 1
    later({ kind: "answer", id: c.id, yes: i === 0, label: c.row })
    S.chat.push({ kind: "card", card: c, answer: c.did[i] })
    S.ask = null
    return true
  }
  if (k === "PageUp") { S.scroll += 8; return true }
  if (k === "PageDown") { S.scroll = Math.max(0, S.scroll - 8); return true }
  if (k === "Enter") { void submit(); return true }
  if (k === "Backspace") { S.draft = S.draft.slice(0, -1); return true }
  if (k.length === 1) { S.draft += k; return true }
  return false
}
const helpKey = (k: string) => { if (k === "Escape" || k === "?" || k === "q") S.screen = null; return true }

// ---- the data: read at the start, every 30 s and after each write ----
let polling: Promise<void> | null = null          // the read in flight
function refresh(): Promise<void> {
  if (!ken) return Promise.resolve()
  return (polling ??= read().finally(() => { polling = null }))
}
async function read() {
  try {
    const d = await load(ken!), t = Date.now(), first = !S.synced
    const had = new Set(S.cards.map((c) => c.id)), was = current(), at = was.card?.id ?? was.task?.id
    const fresh = first ? [] : d.cards.filter((c) => !had.has(c.id))
    const gone = S.cards.filter((c) => !d.cards.some((x) => x.id === c.id))
    for (const c of fresh) c.born = t
    const seen = new Set(S.lately.map((a) => a.at + a.who + a.text))
    S.lately = d.lately.map((a) => (first || seen.has(a.at + a.who + a.text) ? a : { ...a, born: t }))
    Object.assign(S, { tasks: d.tasks, cards: d.cards, synced: hhmm(), offline: "" })
    if (S.close) {          // the open question follows its commitment by id, never the cursor
      const t = d.tasks.find((x) => x.id === S.close!.task.id && !x.done)
      if (t) S.close.task = t
      else { S.msg = `"${S.close.task.title}" was closed elsewhere. Nothing was sent.`; S.close = null }
    }
    const { items, rs } = current(), i = items.findIndex((n) => (rs[n].card?.id ?? rs[n].task?.id) === at)
    if (i >= 0) S.sel = i                                   // the cursor stays on its row
    if (fresh.length) {
      const c = fresh[fresh.length - 1], text = gone.some((g) => g.from === c.from && g.tag === c.tag) ? `${c.from} replaced its card with a newer one` : `New card from ${c.from}`
      if (S.view === "chat") S.note = `${text} · tab to see it`
      else S.msg = `● ${text}.`
      fx.look = t + 900
    }
  } catch { S.offline ||= hhmm() }
  redraw()
}
let again = () => {}
async function start(connect: (ui: Ui) => Promise<Ken>, open: (url: string) => Promise<boolean>) {
  const ui: Ui = {
    screen: (s, url) => {
      Object.assign(S, { screen: s, link: "" })
      if (url) { S.url = url; void open(url).then((ok) => { S.link = ok ? "" : url; redraw() }) }
      if (s === "signedin") fx.glad = Date.now() + 1600
      redraw()
    },
    again: () => new Promise<void>((r) => { again = r }),
  }
  fx.wake = Date.now() + 450
  for (;;) {
    try { ken = await connect(ui); break } catch { Object.assign(S, { screen: "connecting", failed: true }); redraw(); await Bun.sleep(5000) }
  }
  const signed = S.screen === "signedin"
  await refresh()
  if (signed) await Bun.sleep(1600)
  S.screen = null
  redraw()
}
export async function openBrowser(url: string) {
  try { return (await Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", url], { stdout: "ignore", stderr: "ignore" }).exited) === 0 } catch { return false }
}

// ---- motion: one clock drives it all, and none of it runs when the system asks for reduced motion ----
const still = process.env.KEN_STILL === "1" || (process.platform === "darwin"
  && Bun.spawnSync(["defaults", "read", "com.apple.universalaccess", "reduceMotion"], { stderr: "ignore" }).stdout.toString().trim() === "1")
let blinkAt = Date.now() + 2500
function tick() {
  const t = Date.now(), d = t - blinkAt
  let f = "open"
  if (!still) {
    if (t < fx.wake) f = t < fx.wake - 150 ? "closed" : "half"
    else if (S.looking || ["connecting", "signin", "signedout"].includes(S.screen!)) f = ["left", "open", "right", "open"][Math.floor(t / 200) % 4]
    else if (t < fx.glad) f = "glad"
    else if (t < fx.look) f = "right"
    else if (t < fx.glance || (!S.screen && (S.view === "chat" ? S.draft : S.close?.text))) f = "down"
    else if (d >= 0 && d < 280) f = ["half", "closed", "closed", "half"][Math.floor(d / 70)]
    else if (d >= 280) blinkAt = t + 3000 + Math.random() * 3000
  }
  const busy = !still && ((S.leaving && t - S.leaving.at < 1000) || [...S.cards, ...S.lately].some((x) => x.born && t - x.born < 2100)
    || (S.view === "chat" && S.chat.some((b) => b.born && t - b.born < 3000)))
  if (f !== eye || busy) { eye = f; redraw() }
}

// ---- drawing the cells. OpenTUI 0.9.7 leaks native memory on each draw of a <span> (about 5 KB each; 540 MB an hour
// when the eye blinked in a line of spans), so a line is one StyledText, and it draws again only when its parts change ----
const rgb = new Map<string, RGBA>(), c = (hex: string) => rgb.get(hex) ?? rgb.set(hex, RGBA.fromHex(hex)).get(hex)!
const col = (x: string) => c(x === "B" ? T.acc : x === "o" ? "#ffffff" : "#1d1d1f")          // the eye is white in both themes
function chunk(p: P): TextChunk {
  if ("px" in p) {
    const [a, b] = p.px
    if (a === ".") return { __isChunk: true, text: "▄", fg: col(b) }
    if (b === "." || a === b) return { __isChunk: true, text: a === b ? "█" : "▀", fg: col(a) }
    return { __isChunk: true, text: "▀", fg: col(a), bg: col(b) }
  }
  let fg: string | undefined, bg: string | undefined, attributes = 0
  for (const k of (p[1] || "").split(" ")) {
    if (k === "b" || k === "ab" || /^c\d$/.test(k)) attributes |= TextAttributes.BOLD
    if (k === "d") { if (T.dim) fg ??= T.dim; else attributes |= TextAttributes.DIM }
    if (k === "a" || k === "ab") fg = T.acc
    if (k === "r") fg = T.red
    if (k === "band" || k === "glow") bg = T[k]
    if (/^c\d$/.test(k)) fg = T.t[+k[1]]
  }
  // a row is one line: a line break in its text would start a new line at column 0 and cover the row below
  return { __isChunk: true, text: p[0].replace(/[\r\n\t]/g, " "), fg: fg && c(fg), bg: bg && c(bg), attributes }
}
const Line = memo(({ ps }: { ps: L; k: string }) => <text content={new StyledText((ps.length ? ps : [[" "]] as L).map(chunk))} />, (a, b) => a.k === b.k)
let rend: ReturnType<typeof useRenderer> | null = null
const NAMES: Record<string, string> = { up: "ArrowUp", down: "ArrowDown", return: "Enter", enter: "Enter", linefeed: "Enter", escape: "Escape",
  tab: "Tab", backspace: "Backspace", delete: "Delete", pageup: "PageUp", pagedown: "PageDown", space: " " }

export function App({ connect, open }: { connect: (ui: Ui) => Promise<Ken>; open: (url: string) => Promise<boolean> }) {
  const { width: W, height: H } = useTerminalDimensions()
  const [, setN] = useState(0)
  const r = rend = useRenderer()
  redraw = () => setN((n) => n + 1)
  useEffect(() => {
    r.setCursorStyle({ style: "block", blinking: !still, color: c(T.acc) })
    void start(connect, open)
    const a = setInterval(tick, 35), b = setInterval(refresh, 30_000)
    return () => { clearInterval(a); clearInterval(b) }
  }, [])
  useKeyboard((e) => {
    if (e.ctrl && e.name === "c") return void quit()
    if (e.ctrl || e.meta) return
    const k = NAMES[e.name] ?? (e.sequence.length === 1 && e.sequence >= " " ? e.sequence : "")
    if (!k) return
    if (["signin", "signedout"].includes(S.screen!)) { if (k === "Enter" && S.url) void open(S.url); return }
    if (S.screen === "expired") { if (k === "Enter") again(); return }
    if (["connecting", "signedin", "none"].includes(S.screen!)) return
    if ((S.screen === "help" ? helpKey : S.view === "console" ? conKey : chatKey)(k)) redraw()
  })
  usePaste((e) => {
    const s = new TextDecoder().decode(e.bytes).replace(/\s+/g, " ")
    if (S.screen) return
    if (S.view === "chat") S.draft += s
    else if (S.close) S.close.text += s
    redraw()
  })
  const lines = screen(W, H)
  while (lines.length < H) lines.push([])
  const shown = lines.slice(0, H).map((l) => cutParts([["  "], ...l], W - 2))
  // the terminal's own cursor sits on the caret cell of the input (field), and hides when no input shows. INVERSE
  // cannot draw it: OpenTUI swaps the colours of the cell and also sends SGR 7, so the terminal swaps them back
  let at = [0, 0]
  shown.forEach((l, y) => l.reduce((x, p) => { if (!("px" in p) && p[1] === "cur") at = [x + 1, y + 1]; return x + plen(p) }, 0))
  useEffect(() => { r.setCursorPosition(at[0], at[1], at[1] > 0) })
  return <box flexDirection="column">{shown.map((f, i) => <Line key={i} k={JSON.stringify(f)} ps={f} />)}</box>
}
export { S, md, refresh }

if (import.meta.main) {
  if (process.argv[2] === "call") process.exit(await callCli(process.argv.slice(3)))
  const renderer = await createCliRenderer({ exitOnCtrlC: false })
  T = (await renderer.waitForThemeMode(300)) === "light" ? LIGHT : DARK
  createRoot(renderer).render(<App connect={(ui) => session(ui, true)} open={openBrowser} />)
}
