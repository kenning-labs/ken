// Ask's routes: owner-only HTTP, not MCP tools (ARCHITECTURE.md, "Ask in the engine"). POST /turns
// answers 202 at once; the page polls GET /turns/{id} until the turn is done, stopped or failed.
import { UI_HEADER, Unauthorized } from "../api";

/** An entity a message names: it opens the peek. A commitment carries its id. */
export interface Ref {
  kind: string;
  name: string;
  id?: string | null;
}

/** A commitment row in a message's data (ask.py `_cm`). */
export interface Row extends Ref {
  deadline: string | null;
  lane: string | null;
  status: string;
  owner: string | null;
  owner_type?: "person" | "agent" | null;
  project: string | null;
}

/** A ledger change row (ask.py `_change`). */
export interface ChangeRow extends Ref {
  change: string;
  who: string | null;
  by: string | null;
  at: string;
}

/** One tool call of a turn. A write carries its receipt once it is answered. */
export interface Step {
  tool: string;
  title: string;
  write: boolean;
  outcome?: string;
  ok?: boolean | null;
  text?: string;
}

export type Status = "working" | "done" | "stopped" | "failed";

export interface Turn {
  turn_id: string;
  thread: string;
  card_id: string | null;
  text: string;
  status: Status;
  steps: Step[];
  lead: string | null;
  more: string[];
  type: string | null;
  data: unknown;
  sources: Ref[];
  jev: { pick: string; confidence: number; by: string; options: string[] } | null;
  thumb: "up" | "down" | null;
  at: string | null;
  done_at: string | null;
}

/** One thread in the list of chats (GET /threads): a card thread carries its card and whether it is open. */
export interface Thread {
  thread: string;
  title: string; // the first question, cut short
  at: string | null; // the last turn
  card_id: string | null;
  open: boolean | null;
}

/** The engine said no: its status (409: a turn works in this thread) and its words. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const post = body !== undefined;
  const res = await fetch(path, {
    method: post ? "POST" : "GET",
    credentials: "same-origin",
    headers: post ? { ...UI_HEADER, "content-type": "application/json" } : UI_HEADER,
    body: post ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw new Unauthorized("log in to see this");
  const out = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new HttpError(res.status, out.error ?? `the engine answered ${res.status}`);
  return out as T;
}

const one = (id: string) => `/turns/${encodeURIComponent(id)}`;

export const turns = {
  /** A card thread's key comes from the card; any other thread is the key the page picks. */
  start: (text: string, thread: string, card_id?: string) =>
    call<Turn>("/turns", card_id ? { text, card_id } : { text, thread }),
  get: (id: string) => call<Turn>(one(id)),
  stop: (id: string) => call<Turn>(`${one(id)}/stop`, {}),
  thumb: (id: string, thumb: "up" | "down" | null) => call<Turn>(`${one(id)}/thumb`, { thumb }),
  thread: (thread: string) =>
    call<{ turns: Turn[] }>(`/turns?thread=${encodeURIComponent(thread)}`).then((r) => r.turns),
  threads: () => call<{ threads: Thread[] }>("/threads").then((r) => r.threads),
};

/** How often a working turn is read: soon at first, then less often, up to `max` ms. */
export const POLL = { first: 500, max: 4000, grow: 1.5 };
