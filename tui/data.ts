// Ken over MCP for the terminal app: the session (the local engine, KEN_URL + KEN_TOKEN, or the OAuth 2.1 sign-in at
// KEN_URL: the Mac that runs Ken, through `ken-net connect`), the dates, and the engine's rows in the shape the screens
// draw. Only existing MCP tools (engine/src/ken/mcp_server.py).
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const KEN_URL = process.env.KEN_URL || "http://127.0.0.1:8765/mcp"     // the OAuth sign-in's address (ken-net connect)
export const SOURCE = "Ken terminal"          // one source tag for every write of this app

// ---- dates: local wall clock, as the engine writes them ("2027-01-01T14:20"); KEN_NOW fixes it for tests ----
const pad = (n: number) => String(n).padStart(2, "0")
export const clock = () => {
  if (process.env.KEN_NOW) return process.env.KEN_NOW.slice(0, 16)
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const dayNo = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 864e5
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const dt = (o: number) => new Date((dayNo(clock()) + o) * 864e5)
export const off = (iso: string) => dayNo(iso) - dayNo(clock())          // days from today
export const short = (o: number) => `${DOW[dt(o).getUTCDay()]} ${dt(o).getUTCDate()}`
export const date = (o: number) => `${short(o)} ${MON[dt(o).getUTCMonth()]}`          // "Fri 1 Jan"
export const long = (o: number) => (o === 0 ? "today" : date(o))
export const hhmm = () => clock().slice(11, 16)
export const ago = (iso: string) => (off(iso) === 0 && iso.length > 10 ? iso.slice(11, 16) : long(off(iso)))   // today: the time

// ---- the rows the screens draw ----
// due: the row shows the deadline (no slot); deadline: it has one at all; added: the agent or source that added it,
// when that was not you; agent: the owner is an agent (owner_type), not a person
export type Task = { id: string; title: string; day: number; time?: string; min?: number; due?: boolean; late?: number
  project: string; owner?: string; agent?: boolean; from: string; last?: string; done?: boolean; deadline?: string; added?: string }
export type Card = { id: string; from: string; at: string; tag: string; q: string; row: string; now?: string; prop?: string
  fields?: [string, string][]; why?: string; src?: string; yes: string; no: string; ifYes: string; ifNo: string; did: [string, string]; born?: number }
export type Act = { at: string; who: string; text: string; born?: number }

const isUrl = (s: string) => /^https?:\/\//.test(s || "")
export const source = (ev: any[] = []) => ev.map((e) => (isUrl(e.ref) ? e.ref : e.source)).find((s) => s && !s.startsWith("mcp:"))
const dot = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`)
// the source tags of your own writes: the web app's chat, this app, and the engine's default for your words.
// ponytail: a tag is a proxy for who added it; the task's provenance on the tasks() row, if a tag ever misleads
const OWN = new Set(["user", "Ken chat", SOURCE])

export function task(r: any, done = false): Task {
  const late = r.lane === "overdue" && r.deadline                  // only a deadline can be late
  const slot = !late && r.slot?.start
  const at = slot ? r.slot.start : r.deadline
  const origin: string = r.evidence?.[0]?.source || ""              // who added it: the first evidence
  return { id: r.id, title: r.text, day: at ? off(at) : 99, time: slot ? r.slot.start.slice(11, 16) : undefined,
    min: slot ? r.slot.minutes : undefined, due: !slot && !!r.deadline, late: late ? Math.max(0, -off(r.deadline)) : undefined,
    project: r.project ?? "none", owner: r.owner ?? undefined, agent: r.owner_type === "agent", done, deadline: r.deadline ?? undefined,
    added: origin && !OWN.has(origin) && !origin.startsWith("mcp:") ? origin : undefined,
    from: [source(r.evidence), r.created && ago(r.created)].filter(Boolean).join(", "),
    last: r.last_report ? `${r.last_report.what}, ${ago(r.last_report.when)}` : undefined }
}

export const who = (c: any) => (c.who === "ken" ? "Ken" : c.who === "owner" ? "you" : c.who || "an agent")

export function card(c: any): Card {
  const q = c.show.question, prop = c.question && c.question !== q ? String(c.question) : undefined
  const held = /^(identity:|[^:]*$)/.test(c.kind) ? c.current ?? c.existing : null      // the value a yes changes
  const fields: [string, string][] = c.agent ? [["Platform", c.agent.platform || "not given"], ["Rights", (c.agent.rights || []).join(", ")]]
    : c.items ? [["Items", c.items.map((i: any) => i.name).join(", ")]] : []
  return { id: c.card_id, from: who(c), at: off(c.at) === 0 ? c.at.slice(11, 16) : short(off(c.at)), tag: c.title, q,
    row: prop && !c.agent ? `${q} ${prop}` : q, now: held ?? undefined, prop: c.agent || c.items ? undefined : prop,
    fields, why: c.note || undefined, src: source(c.evidence), yes: c.show.yes, no: c.show.no,
    ifYes: c.show.effect[0], ifNo: c.show.effect[1], did: [dot(c.show.done[0]), dot(c.show.done[1])] }
}

const VERB: Record<string, string> = { created: "added", updated: "updated", done: "marked done", dropped: "dropped",
  rescheduled: "moved", assigned: "assigned", linked: "linked", unlinked: "unlinked", forgotten: "forgot" }

// Lately: what your agents and Ken itself wrote today with no card (a change with no card_id), newest first, at most
// 2. A card is in the list already, so it adds no row here
export function lately(changes: any[]): Act[] {
  return changes.filter((r) => ["agent", "ken"].includes(r.by) && VERB[r.change] && !r.card_id)
    .map((r) => ({ at: r.at, who: r.by === "ken" ? "Ken" : r.who || "an agent", text: `${VERB[r.change]} "${r.entry}"` }))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 2).map((a) => ({ ...a, at: a.at.slice(11, 16) }))
}

// each agent keeps one of the five tones: the first time the app sees it, it takes the next one in order, and the
// tone file in the Ken home keeps it. ponytail: the sixth agent shares the first tone; more tones if that happens
const HOME = process.env.KEN_HOME || join(homedir(), ".ken"), TONES = join(HOME, "tui.json")
let tones: Record<string, number> | null = null
export function tone(agent: string): number {
  if (!tones) try { tones = JSON.parse(readFileSync(TONES, "utf8")).tones || {} } catch { tones = {} }
  if (!(agent in tones!)) {
    tones![agent] = Object.keys(tones!).length % 5
    try { mkdirSync(HOME, { recursive: true, mode: 0o700 }); writeFileSync(TONES, `${JSON.stringify({ tones }, null, 2)}\n`) } catch {}
  }
  return tones![agent]
}

// ---- where Ken is, in this order: KEN_URL or KEN_TOKEN from the environment; the local engine of the Ken home
// (KEN_HOME, else ~/.ken: the `http` section of its config.yaml); the Keychain sign-in to KEN_URL; a Ken that answers
// at KEN_URL (its OAuth metadata: `ken-net connect` runs), to sign in there. null: none ----
export type Where = { url: string; token?: string; oauth?: boolean }
export async function where(): Promise<Where | null> {
  const { KEN_URL: url, KEN_TOKEN: token } = process.env
  if (url || token) return token ? { url: KEN_URL, token } : { url: KEN_URL, oauth: true }
  let http: any
  try { http = (Bun.YAML.parse(readFileSync(join(process.env.KEN_HOME || join(homedir(), ".ken"), "config.yaml"), "utf8")) as any)?.http } catch {}
  if (http && typeof http === "object") {
    const host = [undefined, null, "", "*", "0.0.0.0", "::"].includes(http.host) ? "127.0.0.1" : String(http.host)   // bind-all: this machine
    return { url: `http://${host.includes(":") ? `[${host}]` : host}:${http.port ?? 8765}/mcp`, token: http.token ? String(http.token) : undefined }
  }
  if (keychain.read().tokens) return { url: KEN_URL, oauth: true }
  const up = await fetch(new URL("/.well-known/oauth-authorization-server", KEN_URL), { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)
  return up ? { url: KEN_URL, oauth: true } : null
}

// ---- the session ----
// turns: Ask, the engine's chat (ask.py), only when this caller is the owner: an HTTP route beside /mcp with the same
// token. turns(path) GETs it, turns(path, body) POSTs it; an answer that is not 2xx throws its error, with `said`
export type Ken = { call: (tool: string, args?: object, timeout?: number) => Promise<any>; turns?: (path: string, body?: object) => Promise<any> }
// the sign-in screens: screen() with the authorize link opens the browser on it; again() waits for enter. "none":
// no Ken found, the screen that says how to set it up
export type Ui = { screen: (s: "signin" | "signedout" | "expired" | "signedin" | "none", url?: string) => void; again: () => Promise<void> }

export async function load(ken: Ken) {
  const [t, c, ch] = await Promise.all([ken.call("tasks"), ken.call("cards"), ken.call("changes")])
  const open = c.cards.filter((x: any) => x.status === "open")
  return { tasks: [...t.tasks.map((r: any) => task(r)), ...t.done_slots.map((r: any) => task(r, true))],
    cards: open.map(card), lately: lately(ch.changes || []) }
}

// ask: find out whether this caller may use Ask (the app's chat; `ken-tui call` never needs it)
export async function session(ui: Ui, ask = false): Promise<Ken> {
  let client: Client | null = null, signing: Promise<void> | null = null, at = await where()
  if (!at) { ui.screen("none"); while (!(at = await where())) await Bun.sleep(2000) }      // found once `ken init` or `ken-net connect` ran
  const { url, token } = at, auth = at.oauth ? oauth(ui) : null
  const connect = async () => {
    client?.close().catch(() => {})
    client = new Client({ name: "ken-tui", version: "1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(url), auth ? { authProvider: auth.provider, fetch: auth.fetch }
      : { requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} } }))
  }
  const signIn = () => (signing ??= auth!.signIn(connect).finally(() => { signing = null }))
  const once = async (tool: string, args: object, timeout: number) => {
    const r: any = await client!.callTool({ name: tool, arguments: args as any }, undefined, { timeout })
    const text = r.content?.[0]?.text ?? "{}"
    if (r.isError) throw Object.assign(new Error(text), { tool: true })          // Ken answered: no second try
    return JSON.parse(text)
  }
  const run = async (f: () => Promise<any>) => {
    try {
      if (!client) throw new Error("not connected")
      return await f()
    } catch (e: any) {
      if (e.tool) throw e
      // signed out (the access was removed, or the refresh token ended): sign in again. Else the session was
      // lost (a restarted engine, a network gap): connect again, once
      if (e instanceof UnauthorizedError && auth) await signIn()
      else await connect().catch(async (e2) => { if (e2 instanceof UnauthorizedError && auth) await signIn(); else throw e2 })
      return f()
    }
  }
  // one call at a time: two calls that meet an expired access token would both spend the one refresh token (it
  // rotates), and the second would sign this terminal out
  let queue: Promise<unknown> = Promise.resolve()
  const serial = (f: () => Promise<any>) => {
    const next = queue.then(() => run(f), () => run(f))
    queue = next.catch(() => {})
    return next
  }
  const call = (tool: string, args: object = {}, timeout = 60_000) => serial(() => once(tool, args, timeout))
  try {
    await connect()
  } catch (e) {
    if (!(e instanceof UnauthorizedError && auth)) throw e
    await signIn()
  }
  // Ask answers only the owner: the local engine's http.token (or none on a tokenless one), or an OAuth sign-in as
  // You. One GET of the thread list says whether this caller is the owner. An OAuth access token that ended (401) is
  // refreshed in the queue of the MCP calls, by a ping: the MCP transport refreshes it, or signs in again
  const turns = async (path: string, body?: object, again = !!auth): Promise<any> => {
    const bearer = auth ? (await auth.provider.tokens())?.access_token : token
    const r = await fetch(new URL(path, url), { method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000),
      headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(body ? { "content-type": "application/json" } : {}) } })
    if (r.status === 401 && again) { await serial(() => client!.ping()); return turns(path, body, false) }
    const j: any = await r.json().catch(() => ({}))
    if (!r.ok) throw Object.assign(new Error(String(j.error || `HTTP ${r.status}`)), { said: true })
    return j
  }
  const owner = ask && await turns("threads").then((j) => Array.isArray(j.threads), () => false)   // an old engine's UI page is no list
  return owner ? { call, turns } : { call }
}

// `ken-tui call <tool> '<json args>'`: one MCP call to Ken where where() finds it, for scripts such as the Claude
// Code hooks (`ken hook`). It prints the JSON result. A failure is one line on stderr and exit 1. It never signs in
// and never prints a token
export async function callCli([tool, args = "{}"]: string[]) {
  try {
    if (!tool) throw new Error("usage: ken-tui call <tool> '<json args>'")
    const no = () => { throw new Error("Run ken-tui and sign in first") }
    const a = JSON.parse(args), at = await where()
    if (!at) throw new Error("No Ken found: run ken init first")
    if (at.oauth && !keychain.read().tokens) no()
    const ken = await session({ screen: no, again: async () => {} })
    console.log(JSON.stringify(await ken.call(tool, a, 150_000)))
    return 0
  } catch (e: any) {
    console.error(`ken-tui call: ${String(e?.message ?? e).split("\n")[0].slice(0, 300)}`)
    return 1
  }
}

// ---- OAuth 2.1 with Ken at KEN_URL: discovery, dynamic registration, PKCE (the MCP SDK does the protocol), a loopback
// redirect on a free port (Ken ignores the port), and one Keychain item for the client and its tokens. The item keeps
// KEN_URL too: a sign-in to another address (an old Ken Cloud one) is no sign-in here ----
const ITEM = "ken-tui", ACCOUNT = new URL(KEN_URL).host
type Saved = { client?: any; tokens?: any; url?: string }
export const keychain = {
  read(): Saved {          // no `security` (Linux): no sign-in
    try {
      const r = Bun.spawnSync(["security", "find-generic-password", "-s", ITEM, "-a", ACCOUNT, "-w"], { stderr: "ignore" })
      const s = r.exitCode === 0 ? JSON.parse(r.stdout.toString()) : {}
      return s.url === KEN_URL ? s : {}
    } catch { return {} }
  },
  write(s: Saved) {     // the secret goes in on stdin, in hex: never in an argument that `ps` shows
    const hex = Buffer.from(JSON.stringify({ ...s, url: KEN_URL })).toString("hex")
    Bun.spawnSync(["security", "-i"], { stdin: Buffer.from(`add-generic-password -U -s ${ITEM} -a ${ACCOUNT} -X ${hex}\n`), stdout: "ignore", stderr: "ignore" })
  },
  remove() { Bun.spawnSync(["security", "delete-generic-password", "-s", ITEM, "-a", ACCOUNT], { stdout: "ignore", stderr: "ignore" }) },
}

// one refresh at a time on this Mac: the lock is a folder (mkdir makes it or fails at once) in the Ken home. A lock
// that is 30 s old belongs to a process that stopped, and goes; a refresh itself stops after 20 s.
// ponytail: two waiters can both remove one old lock and both go on; a lock with the pid in it if that ever matters
const LOCK = join(HOME, `ken-tui-${ACCOUNT.replace(/[^\w.-]/g, "_")}.lock`)
async function locked<T>(f: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(LOCK), { recursive: true, mode: 0o700 })
  for (;;) {
    try { mkdirSync(LOCK); break } catch (e: any) {
      if (e.code !== "EEXIST") throw e
      try { if (Date.now() - statSync(LOCK).mtimeMs > 30_000) rmSync(LOCK, { recursive: true }) } catch {}
      await Bun.sleep(50)
    }
  }
  try { return await f() } finally { rmSync(LOCK, { recursive: true, force: true }) }
}

function oauth(ui: Ui) {
  let saved = keychain.read(), had = !!saved.tokens, verifier = "", state = "", listen: ReturnType<typeof Bun.serve> | null = null
  let got: (code: string | null) => void = () => {}, link = ""
  const stop = () => { listen?.stop(true); listen = null }
  const redirect = () => {                                  // the loopback callback, started when the SDK asks for it
    listen ??= Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      const u = new URL(req.url)
      if (u.pathname !== "/callback" || !state || u.searchParams.get("state") !== state) return new Response("Not found", { status: 404 })
      const code = u.searchParams.get("code")
      got(code)
      return new Response(code ? "Signed in. Go back to the terminal." : "Not signed in. Go back to the terminal.",
        { headers: { "content-type": "text/plain; charset=utf-8" } })
    } })
    return `http://127.0.0.1:${listen.port}/callback`
  }
  const provider: OAuthClientProvider = {
    get redirectUrl() { return redirect() },
    get clientMetadata() {
      return { client_name: "Ken terminal", redirect_uris: [redirect()], grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"], token_endpoint_auth_method: "none" }
    },
    state: () => (state = crypto.randomUUID()),
    clientInformation: () => saved.client,
    saveClientInformation: (c) => { saved = { ...saved, client: c }; keychain.write(saved) },
    tokens: () => saved.tokens,
    saveTokens: (t) => { saved = { ...saved, tokens: t }; had = true; keychain.write(saved); stop() },
    // in memory only: a failed refresh never deletes the stored sign-in. A new sign-in replaces it
    invalidateCredentials: (scope) => {
      saved = scope === "all" ? {} : scope === "client" ? { tokens: saved.tokens } : scope === "tokens" ? { client: saved.client } : saved
    },
    redirectToAuthorization: (url) => { link = url.toString() },
    saveCodeVerifier: (v) => { verifier = v },
    codeVerifier: () => verifier,
  }
  // the refresh token rotates, and the open app and a `ken-tui call` from a hook share it through the Keychain. So a
  // refresh holds the lock, and reads the item again first: when another process has stored newer tokens, they are
  // the answer, with no refresh. Else the new tokens go into the Keychain before the lock goes
  const fetchFn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const body = init?.body, sent = body instanceof URLSearchParams && body.get("grant_type") === "refresh_token" && body.get("refresh_token")
    if (!sent) return fetch(url, init)
    return locked(async () => {
      const kept = keychain.read()
      if (kept.tokens?.refresh_token && kept.tokens.refresh_token !== sent) {
        saved = kept
        const { issuer, ...tokens } = kept.tokens
        return Response.json(tokens)
      }
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })
      if (!r.ok) return r
      const tokens = { refresh_token: sent, ...(await r.json()) }
      saved = { ...saved, tokens: { ...tokens, issuer: saved.tokens?.issuer } }
      keychain.write(saved)
      return Response.json(tokens)
    })
  }
  // the browser part: the SDK has made the authorize link (redirectToAuthorization); open it, wait for the code
  // (10 min: Ken's pending request lives as long), then trade it for tokens and connect
  async function signIn(connect: () => Promise<void>) {
    for (;;) {
      if (!link) await connect().catch((e) => { if (!(e instanceof UnauthorizedError)) throw e })
      if (!link) return                                       // a refresh did it: connected
      const url = link
      const code = new Promise<string | null>((r) => { got = r; setTimeout(() => r(null), 600_000).unref() })
      ui.screen(had ? "signedout" : "signin", url)
      const c = await code
      link = ""
      if (!c) { stop(); ui.screen("expired"); await ui.again(); continue }
      const t = new StreamableHTTPClientTransport(new URL(KEN_URL), { authProvider: provider })
      await t.finishAuth(c)
      await connect()
      ui.screen("signedin")
      return
    }
  }
  return { provider, fetch: fetchFn, signIn }
}
