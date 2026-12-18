// The engine's MCP tools, called over JSON-RPC: POST /mcp, the stateless JSON transport the
// engine serves to every agent. The session cookie and the X-Ken-UI header make this call the
// owner's; a page on another site cannot send that header.

export class Unauthorized extends Error {}

export type Lane = "overdue" | "today" | "this week" | "someday";

/** One open commitment, as `tasks` returns it. Times are local ISO ("2026-12-02T12:30"). */
export interface Commitment {
  id: string;
  text: string;
  lane: Lane;
  deadline: string | null;
  project: string | null;
  owner: string | null;
  owner_type?: "person" | "agent" | null;
  slot?: { start: string; minutes: number; by?: "user"; missed?: boolean };
  last_report?: { what: string; when: string } | null; // the newest report on it (tell with task_id)
}

export interface TasksResult {
  tasks: Commitment[];
  open_questions: number;
}

export interface Evidence {
  ref: string;
  source: string;
}

/** One open card, as `pending` returns it. `question` is the proposed value; `current` the value now. */
export interface Card {
  card_id: string;
  question: string;
  kind: string;
  title: string;
  type?: string;
  subject: string | null;
  at: string | null;
  existing?: string | null;
  current?: string | null; // the value in the ledger a yes would change; null: a new record
  note?: string | null;
  who?: string | null;
  task_id?: string | null;
  url?: string | null;
  links?: { rel: string; name: string }[];
  evidence?: Evidence[];
  items?: { kind: string; name: string; note: string }[];
  // a card that adds an agent (propose_agent): the agent as proposed. Yes or No only, no edit
  agent?: { name: string; rights: string[]; platform: string; why: string; commitments: string[]; proposed_by: string };
  // a card about a kind (kinds.<plural>) or a record of a defined kind: the JSON as stored, parsed
  json?: { proposed: Record<string, unknown> | null; current: Record<string, unknown> | null };
  // done: the receipt after each answer (past tense); effect: what each answer does (present tense)
  show: { question: string; yes: string; no: string; done: [string, string]; effect?: [string, string] };
}

/** One row of `changes`: who changed what, and when. */
export interface Change {
  entry: string;
  kind: string;
  change: string;
  who: string | null;
  by: "owner" | "agent" | "ken" | null;
  at: string;
  card_id?: string;
  task_id?: string;
  answer?: string;
  raised_by?: string | null; // an answered row, for the owner: the principal whose write raised the card
  type?: "fact" | "change" | "commitment" | "conflict"; // an answered row (and a write for a card): the card's type
  field?: string; // what the change set ("Status", "Deadline"); none for a record's note
  was?: string; // before: for a caller that may decide
  now?: string; // after
}

export interface ChangesResult {
  since: string;
  changes: Change[];
  more?: boolean;
  // over every row, also the ones cut (a yes that wrote counts once, as the write): by_hour keys are local
  // hours ("2026-12-01T22"); by_who, answers ({raiser: {yes: n, no: n}}), answers_by_type and by_day (by_who and
  // answers for each local day, "2026-12-01") only for the owner
  counts?: {
    by_kind: Record<string, number>;
    by_hour?: Record<string, number>;
    by_who?: Record<string, number>;
    answers?: Record<string, Record<string, number>>;
    answers_by_type?: Record<string, Record<string, number>>;
    by_day?: Record<string, { by_who: Record<string, number>; answers: Record<string, Record<string, number>> }>;
  };
}

/** Who read Ken since a time: each caller, its reads, the entry it asked for most. The owner's view. */
export interface ReadsResult {
  since: string;
  agents: { who: string; reads: number; top?: { entry: string; count: number } }[];
  // the entries read most, across every caller: kind is the namespace (null: a name Ken does not hold), key the
  // name or a commitment's id
  entries?: { entry: string; kind: string | null; key: string; count: number }[];
}

/** What a write did: the engine's own word, never inferred. */
export interface Outcome {
  outcome: string;
  text?: string;
  cards?: string[];
}

export interface TaskContext {
  error?: string;
  task?: { text: string; deadline: string | null; owner: string | null; status: string };
  related?: { kind: string; name: string; why: string; note: string }[];
  events?: { what: string; when: string }[];
  last_report?: { what: string; when: string } | null;
}

export interface WhoIs {
  known: boolean;
  name: string;
  kind?: string;
  note?: string;
  links?: { text: string }[];
  history?: { when: string | null; who: string | null; by: string | null; what: string; detail?: string }[];
}

interface RpcReply {
  result?: { content?: { type: string; text?: string }[]; isError?: boolean };
  error?: { message: string };
}

export const UI_HEADER = { "x-ken-ui": "1" };

/** An address a host gave the page in a <meta> tag (the engine's `ui.mcp_url`, `ui.account_url`, `ui.bar_url`),
 * or undefined. */
export const hosted = (name: "ken-mcp-url" | "ken-account-url" | "ken-bar-url") =>
  document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content || undefined;

/** On a host, the one address where an app signs in with the Ken account (OAuth): the host's origin + /mcp. The
 *  host's `ui.mcp_url` is this account's own address, for a token (Ken Cloud: /u/<uid>/mcp). Undefined on a
 *  self-hosted engine: it has no sign-in.
 *  ponytail: the origin rule fits Ken Cloud; give a host its own ui.* address when its sign-in lives elsewhere. */
export function signInUrl(): string | undefined {
  const own = hosted("ken-mcp-url");
  try {
    return own ? `${new URL(own).origin}/mcp` : undefined;
  } catch {
    return undefined;   // not an absolute address: no sign-in to offer
  }
}

/** The host's line on top (Ken Cloud: the free trial's days left), from `ui.bar_url`. {} when there is none. */
export interface Bar {
  text?: string;
  link?: string;
  url?: string;
}

/** GET the bar URL with the session cookie. Quiet: a failed call is no line. */
export const bar = (url: string): Promise<Bar> =>
  fetch(url, { credentials: "same-origin", headers: UI_HEADER })
    .then((res) => (res.ok ? (res.json() as Promise<Bar>) : {}))
    .catch(() => ({}));

let lastId = 0;

/** `keepalive`: the call goes on when the page closes (an answer sent on pagehide). */
export async function callTool<T>(name: string, args: Record<string, unknown> = {}, keepalive = false): Promise<T> {
  const res = await fetch("/mcp", {
    method: "POST",
    keepalive,
    credentials: "same-origin",
    headers: { ...UI_HEADER, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++lastId, method: "tools/call", params: { name, arguments: args } }),
  });
  if (res.status === 401) throw new Unauthorized("log in to see this");
  if (!res.ok) throw new Error(`${name}: the engine answered ${res.status}`);
  const reply = (await res.json()) as RpcReply;
  const text = reply.result?.content?.[0]?.text ?? "";
  if (reply.error || reply.result?.isError) throw new Error(`${name}: ${reply.error?.message ?? text}`);
  const out: unknown = JSON.parse(text);
  if (out && typeof out === "object" && "outcome" in out && out.outcome === "forbidden") {
    throw new Error(`${name}: forbidden`);
  }
  return out as T;
}

export const api = {
  pending: () => callTool<Card[]>("pending"),
  // `owner`: one owner's commitments only ("principal:<id>" is that agent exactly, never a person of that name)
  tasks: (filter = "", owner = "") => callTool<TasksResult>("tasks", owner ? { filter, owner } : { filter }),
  changes: (since: string, until?: string) => callTool<ChangesResult>("changes", until ? { since, until } : { since }),
  reads: (since: string) => callTool<ReadsResult>("reads", { since }),
  decide: (card_id: string, approved: boolean, keepalive = false) => callTool<Outcome>("decide", { card_id, approved }, keepalive),
  // the owner's own tick: provenance user, so it lands without a card
  completeTask: (task_id: string) =>
    callTool<Outcome>("complete_task", { task_id, source: "web UI", provenance: "user" }),
  // your own commitment, for you or for an agent (owner "principal:<id>"): provenance user, so the judge alone checks it
  addTask: (text: string, deadline: string, owner: string) =>
    callTool<Outcome>("add_task", { text, deadline, owner, source: "web UI", provenance: "user" }),
  context: (task_id: string) => callTool<TaskContext>("get_context", { task_id }),
  whoIs: (name: string) => callTool<WhoIs>("who_is", { name }),
};

/** POST /login with the owner's token. Resolves when the engine set the session cookie. */
export async function login(token: string): Promise<void> {
  const res = await fetch("/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { ...UI_HEADER, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `the engine answered ${res.status}`);
  }
}

/** POST /logout. Rejects when the engine did not answer 200 or did not answer. */
export async function logout(): Promise<void> {
  const res = await fetch("/logout", { method: "POST", credentials: "same-origin", headers: UI_HEADER });
  if (!res.ok) throw new Error(`the engine answered ${res.status}`);
}

// ── the owner-only HTTP routes for the agents and their tokens. Not MCP tools: every OAuth app acts as
// the owner, so a tool would let any app make tokens. The session cookie and X-Ken-UI make the call the owner's. ──

/** One agent made with a token (`ken token add` or Plug in): its rights, and its tokens' short ids. Never a secret. */
export interface Principal {
  id: string;
  rights: string[];
  revoked: boolean;
  platform: string | null;
  created_at: number; // ms epoch
  revoked_at: number | null;
  paused?: boolean;   // the owner paused it: each of its tokens is refused until Resume
  paused_at?: number | null;
  proposed_by?: string | null; // an agent from a card: the agent that proposed it (created_at is then your yes)
  tokens: { id: string; revoked: boolean; last_used_at: number | null }[];
}

export async function ownerRoute<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? UI_HEADER : { ...UI_HEADER, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) throw new Unauthorized("log in to see this");
  const out = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(out.error ?? `the engine answered ${res.status}`);
  return out;
}

export const tokens = {
  list: () => ownerRoute<{ principals: Principal[] }>("GET", "/tokens").then((r) => r.principals),
  /** The token is in this answer only: Ken keeps its sha256. */
  /** `new`: a live name is refused (409), never a second token for it; a revoked name is live again. Only a
   *  `name`: one more token for that live agent, with its rights. */
  add: (body: { name: string; rights?: string[]; platform?: string; new?: true }) =>
    ownerRoute<{ name: string; id: string; token: string }>("POST", "/tokens", body),
  setRights: (name: string, rights: string[]) =>
    ownerRoute<{ name: string; rights: string[] }>("PATCH", `/tokens/${encodeURIComponent(name)}`, { rights }),
  /** Pause refuses each of its tokens until Resume; its rights, tokens and data stay. */
  setPaused: (name: string, paused: boolean) =>
    ownerRoute<{ name: string; paused: boolean }>("PATCH", `/tokens/${encodeURIComponent(name)}`, { paused }),
  /** The agent and all its tokens; with `token` (a short id), that one token only. */
  revoke: (name: string, token?: string) =>
    ownerRoute<{ revoked: boolean }>("DELETE", `/tokens/${encodeURIComponent(name)}${token ? `?token=${token}` : ""}`),
};
