// The checks of it.sh (read it first): KEN_URL, KEN_TOKEN (the app's token), HQ_TOKEN (an agent), OWNER_TOKEN (http.token
// in the config.yaml of the temp Ken home), KEN_HOME and KEN_DB come from it.
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createTestRenderer } from "@opentui/core/testing"
import { createRoot } from "@opentui/react"
import { createElement } from "react"

const { KEN_URL, KEN_TOKEN, HQ_TOKEN, OWNER_TOKEN, KEN_HOME, KEN_DB } = process.env as Record<string, string>
const db = new Database(KEN_DB)          // read only by this script; the engine writes it (WAL)
const row = (sql: string, ...args: any[]) => db.query(sql).get(...args) as any
let failed = 0
const check = (ok: unknown, what: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++ }
const never = { screen: () => { throw new Error("no sign-in with KEN_TOKEN") }, again: async () => {} }

// an agent's own client, to seed what an agent writes
const hq = new Client({ name: "hq", version: "1" })
await hq.connect(new StreamableHTTPClientTransport(new URL(KEN_URL), { requestInit: { headers: { Authorization: `Bearer ${HQ_TOKEN}` } } }))
const as = async (c: Client, tool: string, args: object) => JSON.parse(((await c.callTool({ name: tool, arguments: args as any })) as any).content[0].text)
// `ken-tui call` (what the Claude Code hooks run) in its own process, with this environment
const call = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const p = Bun.spawn(["bun", "ken.tsx", "call", ...args], { env, stdout: "pipe", stderr: "pipe" })
  return { code: await p.exited, out: await new Response(p.stdout).text(), err: (await new Response(p.stderr).text()).trim() }
}
// the environment with no KEN_URL and no KEN_TOKEN, and KEN_HOME as given: what a bare `ken-tui` sees
const bare = (home: string) => {
  const env: Record<string, string | undefined> = { ...process.env, KEN_HOME: home }
  delete env.KEN_URL; delete env.KEN_TOKEN
  return env
}
// where() in this process, with no KEN_URL, no KEN_TOKEN and this Ken home
const inBare = <T>(home: string, f: () => T): T => {
  const kept = { KEN_URL: process.env.KEN_URL, KEN_TOKEN: process.env.KEN_TOKEN, KEN_HOME: process.env.KEN_HOME }
  delete process.env.KEN_URL; delete process.env.KEN_TOKEN; process.env.KEN_HOME = home
  try { return f() } finally { for (const [k, v] of Object.entries(kept)) v === undefined ? delete process.env[k] : (process.env[k] = v) }
}
const homes: string[] = []
const home = (config?: string) => {
  const h = mkdtempSync(join(tmpdir(), "ken-it-"))
  homes.push(h)
  if (config) writeFileSync(join(h, "config.yaml"), config)
  return h
}

// ---- 1. the data layer with KEN_URL + KEN_TOKEN ----
const data = await import("./data.ts")
const ken = await data.session(never)
check(!(await data.session(never, true)).turns, "the app's token is not the owner's: no Ask, so the chat keeps find and tell")
const add = (text: string) => ken.call("add_task", { text, source: data.SOURCE, provenance: "user" })
for (const text of ["Build head of content", "Dentist check-up"]) {
  const r = await add(text)
  check(!r.cards.length && row("SELECT 1 AS x FROM tasks WHERE text = ?", text), `add_task as the owner: ${r.outcome}, no card`)
}
const build = row("SELECT id FROM tasks WHERE text = 'Build head of content'").id
const dentist = row("SELECT id FROM tasks WHERE text = 'Dentist check-up'").id
const moved = await as(hq, "reschedule_task", { task_id: build, deadline: "2030-01-07T10:00", source: "session hq" })
check(moved.outcome === "pending" && moved.cards.length === 1, "an agent's reschedule raises one card")
const d = await data.load(ken)
check(d.tasks.length === 2 && d.tasks.every((t) => t.day === 99 && !t.done), "load: two open commitments with no date")
const card = d.cards[0]
check(d.cards.length === 1 && card.from === "hq" && card.q === "Move this task?" && card.yes === "Move it", `load: the card from hq (${card?.row})`)
check(!d.lately.length, "load: a card adds no Lately row")

const yes = await ken.call("answer", { card_id: card.id, approved: true })
check(!["forbidden", "no_such_card", "app_only", "queued"].includes(yes.outcome), `answer: ${yes.outcome}`)
check(!row("SELECT 1 AS x FROM pending WHERE ask_id = ?", card.id), "db: the card is no longer open")
check(row("SELECT deadline FROM tasks WHERE id = ?", build).deadline === new Date(2030, 0, 7, 10).getTime(), "db: the commitment moved to 7 Jan 2030 10:00")
const done = await ken.call("complete_task", { task_id: dentist, source: data.SOURCE, provenance: "user" })
check(row("SELECT status FROM tasks WHERE id = ?", dentist).status === "done", `db: done (${done.outcome})`)
check((await data.load(ken)).cards.length === 0, "load: nothing waits")
check(!(await data.load(ken)).lately.length, "load: the write of an answered card adds no Lately row either")
const found = await ken.call("find", { query: "when is the head of content build" })
check(found.tasks?.[0]?.id === build, "find: the question finds its commitment")
const told = await ken.call("tell", { text: "call the bank on monday", source: data.SOURCE, provenance: "user" })
check(told.outcome === "no_model", "tell: no model here, and it says so")

// ---- 2. where Ken is: the environment, then the local engine of the Ken home, then (section 3) the sign-in ----
const w = await data.where()
check(w?.url === KEN_URL && w.token === KEN_TOKEN && !w.oauth, "where: KEN_URL and KEN_TOKEN come first")
const local = await inBare(KEN_HOME, data.where)
check(local?.url === KEN_URL && local.token === OWNER_TOKEN && !local.oauth, "where: no environment, so the engine of the Ken home (http: host, port, token)")
const any = await inBare(home("http:\n  host: '*'\n  port: 9\n"), data.where)
check(any?.url === "http://127.0.0.1:9/mcp" && !any.token && !any.oauth, `where: host * means this machine (${any?.url})`)
// no http section, no config and no sign-in: the OAuth sign-in at KEN_URL when Ken answers there (ken-net connect), else none
const there = await inBare(home("llm: {}\n"), data.where)
check(there?.url === KEN_URL && there.oauth && !there.token, "where: no http section and no sign-in, and Ken answers at KEN_URL: sign in there")
process.env.KEN_URL = "http://127.0.0.1:9/mcp"
const nothing = await import("./data.ts?nothing")           // a fresh copy of the module: nothing answers at its KEN_URL
process.env.KEN_URL = KEN_URL
check(await inBare(home(), nothing.where) === null, "where: no config, no sign-in and nothing at KEN_URL: no Ken")
const viaHome = await call(bare(KEN_HOME), "tasks")
check(viaHome.code === 0 && JSON.parse(viaHome.out || "{}").tasks?.length === 1, `ken-tui call with only the Ken home: the local engine answers (${viaHome.err || "ok"})`)
check(!(viaHome.out + viaHome.err).includes(OWNER_TOKEN), "ken-tui call with only the Ken home prints no token")
const down = await call(bare(home("http:\n  port: 9\n")), "tasks")
check(down.code === 1 && down.err.startsWith("ken-tui call: ") && !down.err.includes("\n"), `ken-tui call to an engine that is not running: one line (${down.err})`)

// ---- 3. the sign-in, on macOS: OAuth 2.1 + PKCE against a fake gateway in front of the same engine ----
if (process.platform === "darwin") {
  const codes = new Map<string, { challenge: string; redirect: string }>(), access = new Set<string>(), refresh = new Set<string>()
  const seen: string[] = [], id = () => crypto.randomUUID().replaceAll("-", "")
  const gw = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const u = new URL(req.url), base = `http://127.0.0.1:${gw.port}`, json = (o: object, status = 200) => Response.json(o, { status })
    if (u.pathname === "/.well-known/oauth-protected-resource/mcp") return json({ resource: `${base}/mcp`, authorization_servers: [`${base}/`], scopes_supported: ["ken"] })
    if (u.pathname === "/.well-known/oauth-authorization-server") return json({ issuer: `${base}/`, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] })
    if (u.pathname === "/register") { const m = await req.json(); seen.push(`register ${m.client_name}`); return json({ ...m, client_id: "c-1", client_id_issued_at: 1 }, 201) }
    if (u.pathname === "/authorize") {                           // the owner clicks Approve at once
      const p = u.searchParams, redirect = p.get("redirect_uri")!, code = id()
      if (!/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect) || p.get("code_challenge_method") !== "S256") return json({ error: "invalid_request" }, 400)
      codes.set(code, { challenge: p.get("code_challenge")!, redirect })
      return Response.redirect(`${redirect}?code=${code}&state=${p.get("state")}&iss=${encodeURIComponent(`${base}/`)}`, 302)
    }
    if (u.pathname === "/token") {
      const f = new URLSearchParams(await req.text()), issue = () => { const a = id(), r = id(); access.add(a); refresh.add(r); return json({ access_token: a, token_type: "Bearer", expires_in: 3600, refresh_token: r }) }
      seen.push(`token ${f.get("grant_type")}`)
      if (f.get("grant_type") === "refresh_token") return refresh.delete(f.get("refresh_token")!) ? issue() : json({ error: "invalid_grant" }, 400)
      const c = codes.get(f.get("code")!)
      codes.delete(f.get("code")!)
      const pkce = c && new Bun.CryptoHasher("sha256").update(f.get("code_verifier")!).digest("base64url") === c.challenge
      return pkce && f.get("redirect_uri") === c.redirect ? issue() : json({ error: "invalid_grant" }, 400)
    }
    // as the engine: an OAuth token in, the engine's token out. The sign-in is as You: Ask (/threads, /turns) gets the owner's
    if (u.pathname === "/mcp" || u.pathname === "/threads" || u.pathname.startsWith("/turns")) {
      if (!access.has((req.headers.get("authorization") || "").slice(7)))
        return new Response("sign in", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` } })
      const headers = new Headers(req.headers)
      headers.set("authorization", `Bearer ${u.pathname === "/mcp" ? KEN_TOKEN : OWNER_TOKEN}`)
      headers.delete("host")
      const r = await fetch(new URL(u.pathname + u.search, KEN_URL), { method: req.method, headers, body: req.method === "GET" ? undefined : await req.arrayBuffer() })
      return new Response(r.body, { status: r.status, headers: r.headers })
    }
    return new Response("not found", { status: 404 })
  } })
  process.env.KEN_URL = `http://127.0.0.1:${gw.port}/mcp`
  delete process.env.KEN_TOKEN
  const oauth = await import("./data.ts?oauth")             // a fresh copy of the module, with the fake gateway's address
  oauth.keychain.remove()
  const screens: string[] = []
  const ui = { screen: (s: string, url?: string) => { screens.push(s); if (url) void fetch(url) }, again: async () => {} }  // fetch follows the redirect to the app's loopback
  const ken2 = await oauth.session(ui as any, true)
  check(screens.join(" ") === "signin signedin", `sign-in: ${screens.join(" ")}`)
  check(seen.join(", ") === "register Ken terminal, token authorization_code", `the gateway saw: ${seen.join(", ")}`)
  check((await oauth.load(ken2)).tasks.length === 1, "signed in: the same engine answers")
  const kept = oauth.keychain.read()
  check(kept.client?.client_id === "c-1" && access.has(kept.tokens?.access_token) && refresh.has(kept.tokens?.refresh_token), "the Keychain item holds the client and the live tokens")
  access.clear()                                              // the access token ends (1 h on Ken Cloud)
  check((await oauth.load(ken2)).tasks.length === 1 && seen.at(-1) === "token refresh_token", "an ended access token: refreshed, and the call goes through")
  check(refresh.has(oauth.keychain.read().tokens?.refresh_token), "the Keychain item holds the rotated refresh token")
  check(!!ken2.turns, "the sign-in as You: Ask")
  access.clear()
  const asked0 = seen.length, threads = await ken2.turns!("threads").catch((e) => e)
  check(Array.isArray(threads.threads) && seen.slice(asked0).join(", ") === "token refresh_token",
    `Ask with an ended access token: one refresh, in the queue of the MCP calls, and the call goes through (${seen.slice(asked0).join(", ") || threads})`)
  check((await oauth.load(ken2)).tasks.length === 1 && seen.length === asked0 + 1, "... and the MCP calls use the new access token")
  // the Keychain sign-in: with no environment and no config in the Ken home, where() finds it
  const signed = await inBare(home(), oauth.where)
  check(signed?.url === process.env.KEN_URL && signed.oauth && !signed.token, "where: no environment and no config: the Keychain sign-in")
  // `ken-tui call` (what the Claude Code hooks run) with the same Keychain item: two processes meet an ended access
  // token at the same time, as the open app and a hook can. One refreshes; the other takes the tokens it stored
  const now = () => ({ ...process.env })          // the env of now: the fake gateway, no KEN_TOKEN
  access.clear()
  const before = seen.length
  const both = await Promise.all([call(now(), "tasks"), call(now(), "find", JSON.stringify({ query: "head of content" }))])
  check(both.every((r) => r.code === 0) && JSON.parse(both[0].out).tasks.length === 1 && JSON.parse(both[1].out).tasks?.[0]?.id === build,
    `two calls at once both go through (${both.map((r) => r.err || r.code).join(", ")})`)
  check(seen.slice(before).filter((s) => s === "token refresh_token").length === 1, "two calls at once: one refresh")
  const live = oauth.keychain.read().tokens
  check(access.has(live?.access_token) && refresh.has(live?.refresh_token), "two calls at once: the Keychain item holds one valid sign-in")
  check(!JSON.stringify(both).includes(live?.access_token) && !JSON.stringify(both).includes(live?.refresh_token), "ken-tui call prints no token")
  access.clear(); refresh.clear()                             // the sign-in ends on the server
  const dead = await call(now(), "tasks")
  check(dead.code === 1 && dead.err === "ken-tui call: Run ken-tui and sign in first" && !!live && oauth.keychain.read().tokens?.refresh_token === live.refresh_token,
    `a failed refresh: one clear line (${dead.err}), and the stored sign-in stays`)
  screens.length = 0                                          // the owner removes this terminal in Settings
  check((await oauth.load(ken2)).tasks.length === 1 && screens.join(" ") === "signedout signedin", `signed out, then in again: ${screens.join(" ")}`)
  oauth.keychain.remove()
  const none = await call(now(), "tasks")
  check(none.code === 1 && none.err === "ken-tui call: Run ken-tui and sign in first", `nobody signed in: ${none.err}`)
  check(!oauth.keychain.read().tokens, "the test Keychain item is deleted")
  const again = await inBare(home(), oauth.where)
  check(again?.oauth && again.url === process.env.KEN_URL, "where: the sign-in is gone, and Ken answers at KEN_URL: sign in there")
  // a sign-in stored for another address (an old Ken Cloud one) is no sign-in here
  const item = Buffer.from(JSON.stringify({ tokens: live, url: "https://api.kenninglabs.com/mcp" })).toString("hex")
  Bun.spawnSync(["security", "-i"], { stdin: Buffer.from(`add-generic-password -U -s ken-tui -a 127.0.0.1:${gw.port} -X ${item}\n`), stdout: "ignore" })
  const raw = Bun.spawnSync(["security", "find-generic-password", "-s", "ken-tui", "-a", `127.0.0.1:${gw.port}`], { stdout: "ignore", stderr: "ignore" })
  check(raw.exitCode === 0 && !oauth.keychain.read().tokens, "a stored sign-in for another address: no sign-in here")
  oauth.keychain.remove()
  gw.stop(true)
}

// ---- 4. the console on this engine, by its keys (OpenTUI's test renderer, 60 columns): x with no question, x with a
// note while a new card arrives, ⌫ with a reason, and z before the 5 s are over. Last: sections 2 and 3 count the open
// commitments ----
process.env.KEN_STILL = "1"
const app = await import("./ken.tsx")
const S = app.S
const today = data.clock().slice(0, 10)
const seed = async (text: string, deadline = today) => {
  await ken.call("add_task", { text, deadline, source: data.SOURCE, provenance: "user" })
  return row("SELECT id FROM tasks WHERE text = ?", text).id as string
}
const plants = await seed("Water the plants", "")
await ken.call("schedule_task", { task_id: plants, start: `${today}T00:01`, minutes: 30, source: data.SOURCE, provenance: "user" })
const deck = await seed("Send Mira the deck"), flyers = await seed("Print the old flyers"), receipts = await seed("Keep the receipts")
const tr = await createTestRenderer({ width: 60, height: 32 })
// the renderer catches an error and keeps the process alive: a section that stops half way fails, and does not hang
setTimeout(() => { console.log("FAIL the console section did not finish in 90 s"); process.exit(1) }, 90_000).unref()
createRoot(tr.renderer).render(createElement(app.App, { connect: async () => ken, open: async () => false }))
for (let i = 0; i < 100 && (S.screen !== null || !S.synced); i++) await Bun.sleep(50)
const key = async (k: string) => { tr.mockInput.pressKey(k as any); await Bun.sleep(20); await tr.renderOnce() }
const type = async (s: string) => { for (const c of s) await key(c) }
const shown = () => tr.captureCharFrame()
const pick = async (title: string) => {          // the cursor to the commitment's row: the row with ›
  for (let i = 0; i < 12; i++) await key("k")
  for (let i = 0; i < 12 && !shown().split("\n").some((l) => l.includes("› ") && l.includes(title)); i++) await key("j")
}
await pick("Water the plants"); await key("x")
check(!S.close && S.msg === '✓ Done: "Water the plants".', `x on your own commitment with no deadline: done at once, no question (${S.msg})`)
await pick("Send Mira the deck"); await key("x")
check(S.close?.kind === "done" && shown().includes("Ken asks because it had a"), "x on a commitment with a deadline: Ken asks what came of it, and why")
await type("sent. she wants a call")
await as(hq, "reschedule_task", { task_id: build, deadline: "2030-02-04T10:00", source: "session hq" })
await app.refresh()                             // a new card comes in while the line is open
await type(" on friday")                        // its "n" and "y" are text, not answers
check(S.cards.length === 1 && S.close?.task.id === deck && S.close.text === "sent. she wants a call on friday" && shown().includes("on friday"),
  `a new card while the line is open: the line stays on its commitment, with the text (${S.close?.text})`)
await key("\r")
check(S.ops.every((o) => o.kind !== "answer"), "the letters typed in the line answered no card")
await pick("Print the old flyers"); await key("\x7f")
check(S.close?.kind === "drop" && shown().includes("Why?"), "⌫: Ken asks why")
await type("the event moved online"); await key("\r")
await pick("Keep the receipts"); await key("x"); await key("\r"); await key("z")
check(S.msg === "Undone.", `z before the 5 s are over: ${S.msg}`)
const status = (id: string) => row("SELECT status FROM tasks WHERE id = ?", id).status
check([plants, deck, flyers, receipts].every((id) => status(id) === "open"), "nothing is sent before the 5 s are over")
const note = () => row("SELECT text FROM inbox WHERE kind = 'message' AND json_extract(meta, '$.task_id') = ?", deck)
for (let i = 0; i < 60 && !(status(plants) === "done" && status(deck) === "done" && status(flyers) === "dropped" && note()); i++) await Bun.sleep(250)
check(status(plants) === "done", "db: done, with no note")
check(status(deck) === "done" && note()?.text.includes("sent. she wants a call on friday"), `db: done, and the note reached the engine as a tell with its task_id (${note()?.text})`)
check(row("SELECT drop_reason FROM tasks WHERE id = ?", flyers).drop_reason === "the event moved online", "db: dropped, with the reason")
await Bun.sleep(1500)                           // past the 5 s of the undone one too
check(status(receipts) === "open" && !row("SELECT 1 AS x FROM inbox WHERE kind = 'tool' AND text LIKE ?", `%${receipts}%`), "db: the undone one never reached the engine")
for (let i = 0; i < 40 && S.msg.includes("reads your note"); i++) await Bun.sleep(250)
check(!S.tasks.some((t) => t.id === flyers || t.id === deck), `the app reads again after the writes (${S.msg})`)
await pick("Keep the receipts"); await key("\x7f"); await type("no")
await ken.call("complete_task", { task_id: receipts, source: "session hq", provenance: "user" })
await app.refresh(); await app.refresh()        // the second: a read that started before the write ends first
check(!S.close && S.msg === '"Keep the receipts" was closed elsewhere. Nothing was sent.', `closed elsewhere while its line is open: the line goes (${S.msg})`)
tr.renderer.destroy()

// ---- 5. the chat with the owner's token (http.token of the Ken home): every message goes to Ask, the engine's chat,
// on the fake model of it.sh. A question reaches /turns and not find, the answer keeps its list, esc stops a turn, a
// card the turn raised asks y or n, and the talk about a card sends its card_id (section 1: another token has no Ask) ----
check(!(await inBare(KEN_HOME, () => data.session(never))).turns, "the owner's token with no ask (ken-tui call): no Ask")
const owner = await inBare(KEN_HOME, () => data.session(never, true))          // where() runs before the first await
check(!!owner.turns, "the owner's token of the Ken home: Ask")
const used: string[] = []
const spy = { ...owner, call: (tool: string, args?: object, timeout?: number) => { used.push(tool); return owner.call(tool, args, timeout) } }
const chat = await import("./ken.tsx?ask")                  // a fresh copy of the app, on the owner's session
const C = chat.S
const tr2 = await createTestRenderer({ width: 60, height: 32 })
createRoot(tr2.renderer).render(createElement(chat.App, { connect: async () => spy, open: async () => false }))
for (let i = 0; i < 100 && (C.screen !== null || !C.synced); i++) await Bun.sleep(50)
const key2 = async (k: string) => { tr2.mockInput.pressKey(k as any); await Bun.sleep(20); await tr2.renderOnce() }
const say = async (s: string) => { for (const c of s) await key2(c); await key2("\r") }
const until = async (f: () => unknown) => { for (let i = 0; i < 200 && !f(); i++) { await Bun.sleep(100); await tr2.renderOnce() } }
const turn = (text: string) => row("SELECT * FROM chat_turns WHERE text = ?", text)
const frame = () => tr2.captureCharFrame().split("\n")
const pick2 = async (text: string) => {          // the cursor to the console row with this text
  for (let i = 0; i < 12; i++) await key2("k")
  for (let i = 0; i < 12 && !frame().some((l) => l.includes("› ") && l.includes(text)); i++) await key2("j")
}
await key2("\t"); await say("what projects do i have?")
await until(() => !C.looking)
const asked = turn("what projects do i have?")
check(asked?.thread === "tui" && asked.status === "done" && JSON.parse(asked.steps).some((x: any) => x.tool === "tasks"),
  `a question goes to Ask, in the app's own thread (${asked?.thread}, ${asked?.status})`)
check(!used.includes("find") && !used.includes("tell"), `... and not to find or tell (the app called ${[...new Set(used)].join(", ")})`)
const shown2 = frame(), at = shown2.findIndex((l) => l.includes("• Water the plants"))
check(shown2.some((l) => l.includes("You have two open projects.")) && at > 0 && /^ {6}\S/.test(shown2[at + 1]),
  `the answer renders, its list with •, and a list line that wraps keeps its indent ("${shown2[at + 1]?.trimEnd()}")`)
await say("wait for me")
await until(() => turn("wait for me")?.status === "working" && C.turn)
check(frame().some((l) => l.includes("esc stop")), "a turn at work: esc stops it")
await key2("\x1b")
await until(() => !C.looking)
check(turn("wait for me")?.status === "stopped" && C.view === "chat" && C.chat.at(-1)?.text === "You stopped Ken." && frame().some((l) => l.includes("You stopped Ken.")),
  `esc stops the turn, and the chat says so in one line (${turn("wait for me")?.status})`)
const before = new Set(C.cards.map((c) => c.id))
await say("add a scout agent")
await until(() => !C.looking)
const scout = JSON.parse(turn("add a scout agent")?.steps || "[]").map((x: any) => x.outcome).join(", ")
check(!!C.ask && !before.has(C.ask.id) && frame().some((l) => l.includes("└ Saving a change")),
  `a card the turn raised asks y or n in the chat (${C.ask?.q}; the write: ${scout})`)
await key2("\t")                                           // the console
const moving = C.cards.find((c) => c.from === "hq")!
await pick2("Move this task"); await key2("d")
check(C.card?.id === moving.id, "d on hq's card: the chat about it")
await say("is monday ok?")
await until(() => !C.looking)
const talk = turn("is monday ok?")
check(talk?.card_id === moving.id && talk.thread === `card:${moving.id}` && C.chat.at(-1)?.answer === "Monday works: nothing else is planned then.",
  `the talk about a card sends its card_id (${talk?.thread})`)
const printer = await seed("Call the printer")
await chat.refresh()
await key2("\t"); await pick2("Call the printer"); await key2("d")
check(C.about?.id === printer, "d on a commitment: the chat about it")
await say("move it to monday")
await until(() => !C.looking)
const about = row("SELECT text FROM chat_turns WHERE text LIKE '%move it to monday'")?.text
check(about === `About the commitment "Call the printer" (${printer}): move it to monday`, `the talk about a commitment names it and its id (${about})`)
tr2.renderer.destroy()

for (const h of homes) rmSync(h, { recursive: true, force: true })
console.log(failed ? `it.sh: ${failed} failed` : "it.sh: all passed")
process.exit(failed ? 1 : 0)
