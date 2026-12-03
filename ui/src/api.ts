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
}

export interface ChangesResult {
  since: string;
  changes: Change[];
  more?: boolean;
}

/** Who read Ken since a time: each caller, its reads, the entry it asked for most. The owner's view. */
export interface ReadsResult {
  since: string;
  agents: { who: string; reads: number; top?: { entry: string; count: number } }[];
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
let lastId = 0;

export async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch("/mcp", {
    method: "POST",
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
  tasks: (filter = "") => callTool<TasksResult>("tasks", { filter }),
  changes: (since: string) => callTool<ChangesResult>("changes", { since }),
  reads: (since: string) => callTool<ReadsResult>("reads", { since }),
  decide: (card_id: string, approved: boolean) => callTool<Outcome>("decide", { card_id, approved }),
  // the owner's own tick: provenance user, so it lands without a card
  completeTask: (task_id: string) =>
    callTool<Outcome>("complete_task", { task_id, source: "web UI", provenance: "user" }),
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

export async function logout(): Promise<void> {
  await fetch("/logout", { method: "POST", credentials: "same-origin", headers: UI_HEADER });
}
