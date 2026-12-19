// Agents: each agent with its own token, its rights and what it did this week. Tokens live here:
// Plug in makes one (PlugIn.tsx), Make its token the first one of an agent from a card you proposed (it has none),
// Replace the token makes a new one for a lost one, Pause stops it until Resume,
// Revoke stops the agent.
// The data: GET /tokens (owner only), changes(since Monday) for the week's rows, reads(since Monday), and pending
// for what waits. The list and an agent's page count from the same rows, so they agree. The commitments you give an
// agent: tasks(owner="principal:<id>"); the agent reads them with tasks(mine=true) at its next call.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { type Card, type Change, type Principal, api, tokens } from "../api";
import { type Flip, RightsTable, WEB_READ, canPropose, canRead, rightsTrust, trustWord, where } from "../agents/rights";
import "../agents/agents.css";
import type { Answers } from "../home/answers";
import { NeedsYou } from "../home/NeedsYou";
import { Face, Icon, Peek, State } from "../parts";
import { KINDS, dueLabel, kindOfNoun, ledger } from "../ledger/data";
import { EntryLink } from "../ledger/shared";
import { ago, dayLabel, dayKey, hm, isoLocal, parseLocal, shortDate, weekStart } from "../time";
import { Setup, TokenRow, platOf } from "./PlugIn";

const agent = (id: string) => ({ key: id, kind: "agent" as const, name: id });
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`;
const waitsW = (n: number) => `${n} ${n === 1 ? "waits" : "wait"} for you`;
const SHOW = 5;   // the week's rows before "Show all"

export function lastUsed(p: Principal): number | null {
  return Math.max(0, ...p.tokens.map((t) => t.last_used_at ?? 0)) || null;
}

/** One word for where an agent stands. "active" means its token works and it has called; never "online now". */
export function status(p: Principal): "active" | "paused" | "not used yet" | "no live token" | "revoked" {
  if (p.revoked) return "revoked";
  if (p.paused) return "paused";
  if (!p.tokens.some((t) => !t.revoked)) return "no live token";
  return lastUsed(p) ? "active" : "not used yet";
}
const off = (p: Principal) => ["revoked", "paused", "no live token"].includes(status(p));

/** The week's changes, shared by the list and an agent's page: one read, cached. */
function useWeek(now: number) {
  const since = weekStart(now);
  return useQuery({ queryKey: ["changes", "week", since], queryFn: () => api.changes(isoLocal(since)) });
}

/** What a change did, after its verb: "Status Open → Done", or "New: " and what it holds. Null: nothing to say. */
function diffOf(c: Change): ReactNode {
  const now = c.field === "Deadline" && c.now ? `${shortDate(parseLocal(c.now))}, ${hm(parseLocal(c.now))}` : c.now;
  if (c.change === "created") return now ? <span className="dif">New: {now}</span> : null;
  if (!now && !c.was) return null;
  return (
    <span className="dif">
      {c.field && `${c.field} `}
      {c.was && <><del>{c.was}</del> → </>}
      {now && <ins>{now}</ins>}
    </span>
  );
}
export const Diff = ({ c }: { c: Change }) => diffOf(c);

const VERB: Record<string, string> = {
  created: "Added", updated: "Updated", done: "Marked done", dropped: "Dropped", rescheduled: "Moved the deadline",
  assigned: "Assigned", linked: "Linked", unlinked: "Unlinked", forgotten: "Forgot", answered: "Proposed",
};
/** What became of a change: your answer, "applied" (the judge was sure, no card), or it waits. */
type Ans = "yes" | "no" | "not_same" | "failed" | "applied" | "wait";
const ANSWER: Record<Exclude<Ans, "wait">, string> = {
  yes: "You said yes", no: "You said no", not_same: "You said not the same", failed: "Could not apply", applied: "Applied",
};

type Row = { key: string; at: number; entry: string; verb: string; ans: Ans; c?: Change; to?: string };

/** The entry's page in the Ledger: a commitment by its id, a record by its name. */
export function entryLink(c: Pick<Change, "kind" | "entry" | "task_id">): string | undefined {
  const k = kindOfNoun(c.kind);
  return k && (c.kind !== "tasks" || c.task_id) ? `/ledger/${k.seg}/${encodeURIComponent(c.task_id ?? c.entry)}` : undefined;
}

/** This agent's week: its writes (a yes on its card is that write: "You said yes"), its proposals you said
 *  no to, and its cards that wait. Newest first. */
export function weekRows(name: string, changes: Change[], cards: Card[]): Row[] {
  const rows: Row[] = [];
  changes.forEach((c, i) => {
    if (c.who === name && c.change !== "answered") {
      rows.push({ key: `c${i}`, at: parseLocal(c.at), entry: c.entry, verb: VERB[c.change] ?? c.change,
        ans: c.card_id ? "yes" : "applied", c, to: entryLink(c) });
    } else if (c.change === "answered" && c.raised_by === name && c.answer !== "yes") {
      const ans = (["no", "not_same", "failed"] as const).find((a) => a === c.answer) ?? "no";
      rows.push({ key: `c${i}`, at: parseLocal(c.at), entry: c.entry, verb: "Proposed", ans });
    }
  });
  cards.filter((c) => c.who === name).forEach((c) => {
    rows.push({ key: c.card_id, at: c.at ? parseLocal(c.at) : Date.now(), entry: c.subject || c.title, verb: "Proposed", ans: "wait" });
  });
  return rows.sort((a, b) => b.at - a.at);
}

/** "10 changes · 7 yes · 1 no", from the rows. */
function weekLine(rows: Row[]): string {
  if (!rows.length) return "no changes";
  const yes = rows.filter((r) => r.ans === "yes").length;
  const no = rows.filter((r) => r.ans === "no" || r.ans === "not_same").length;
  return [plural(rows.length, "change"), yes && `${yes} yes`, no && `${no} no`].filter(Boolean).join(" · ");
}

/** A count of what waits: blue dot, to Home. */
function Waits({ n, children }: { n: number; children?: ReactNode }) {
  return <Link className="w" to="/" aria-label={`${waitsW(n)} on Home`}>{children ?? n}</Link>;
}

export function Agents() {
  const [now] = useState(Date.now);
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const week = useWeek(now);
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const tasks = useQuery({ queryKey: ["tasks"], queryFn: () => api.tasks() });   // Home's read: the open commitments
  const owns = (id: string) => (tasks.data?.tasks ?? []).filter((t) => t.owner_type === "agent" && t.owner === id).length;
  const all = [...(list.data ?? [])].sort((a, b) => Number(a.revoked) - Number(b.revoked) || (lastUsed(b) ?? 0) - (lastUsed(a) ?? 0));
  const counts = Object.entries(all.reduce<Record<string, number>>((o, p) => ({ ...o, [status(p)]: (o[status(p)] ?? 0) + 1 }), {}));
  return (
    <div className="agx">
      <div className="agbar">
        <span>{all.length > 0 && counts.map(([t, n]) => `${n} ${t}`).join(" · ")}</span>
        <Link className="btn" to="/agents/new"><Icon name="plus" />Plug in an agent</Link>
      </div>
      {list.isPending ? <State>Loading the agents…</State>
        : list.isError ? <State retry={() => void list.refetch()}>Could not load the agents: {list.error.message}</State>
        : !all.length ? (
          <p className="agnone">
            <b>No agents yet.</b> Plug in your first one: Claude Code, Paperclip, Grok, Codex, n8n or any MCP client.
            Each agent gets its own token and its own rights, and every change it makes shows its name.
          </p>
        ) : (
          <table className="agt">
            <thead><tr><th>Agent</th><th>Rights and trust</th><th>This week</th><th>Waits for you</th><th><span className="sr-only">Open</span></th></tr></thead>
            <tbody>
              {all.map((p) => {
                const rows = weekRows(p.id, week.data?.changes ?? [], cards.data ?? []);
                const waits = rows.filter((r) => r.ans === "wait").length;
                return (
                  <tr key={p.id}>
                    <td>
                      <span className="who2">
                        <Face actor={agent(p.id)} size={32} platform={p.platform} off={off(p)} />
                        <span>
                          <Link className="nm" to={`/agents/${encodeURIComponent(p.id)}`}>{p.id}</Link>
                          <span className="mt">{p.platform || "Platform not set"} · {status(p)}{owns(p.id) > 0 && ` · ${plural(owns(p.id), "open commitment")}`}</span>
                        </span>
                      </span>
                    </td>
                    <td data-l="Rights">{p.revoked ? <span className="dim">no access</span> : rightsTrust(p.rights)}</td>
                    <td className="dim" data-l="This week">{week.isPending ? "…" : weekLine(rows)}</td>
                    <td data-l={waits ? "Waits for you" : undefined}>{waits > 0 && <Waits n={waits} />}</td>
                    <td className="go" aria-hidden="true"><Icon name="go" /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      {week.data?.more && <p className="agnote dim">Only the newest 200 changes of the week are counted here.</p>}
    </div>
  );
}

/** A line that says what a change did: "Saved … Undo", "Not saved … Try again", "Undone." */
type Said = { text: string; act?: { label: string; run: () => void } } | null;
function Status({ said }: { said: Said }) {
  return (
    <p className="agst" role="status">
      {said?.text}
      {said?.act && <> <button type="button" className="lnk in" onClick={said.act.run}>{said.act.label}</button></>}
    </p>
  );
}

/** An agent's page. With `name` it is bare, for a panel (the Office): its status line, what waits for you from it
 *  (answered through `answers`), its commitments with the Give form, and Pause or Resume; no Back link and no h1
 *  (the panel's title names it). */
export function AgentPage({ name: given, answers, onGave }: { name?: string; answers?: Answers; onGave?: () => void }) {
  const param = useParams().name ?? "";
  const name = given ?? param;
  const bare = given !== undefined;
  const top = bare ? null : <Back />;
  const [now] = useState(Date.now);
  const since = weekStart(now);
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const week = useWeek(now);
  const reads = useQuery({ queryKey: ["reads", "week", since], queryFn: () => api.reads(isoLocal(since)) });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const [all, setAll] = useState(false);
  const p = list.data?.find((x) => x.id === name);

  if (list.isPending) return <div className="agx">{top}<State>Loading {name}…</State></div>;
  if (list.isError) return <div className="agx">{top}<State retry={() => void list.refetch()}>Could not load the agents: {list.error.message}</State></div>;
  if (!p) {
    return (
      <div className="agx">
        {top}
        {!bare && <h1>{name}</h1>}
        <p className="dim">No agent with a token has this name. An agent from the engine's config file (http.agent_tokens) shows only in its changes.</p>
      </div>
    );
  }

  const rows = weekRows(name, week.data?.changes ?? [], cards.data ?? []);
  const shown = all ? rows : rows.slice(0, SHOW);
  const days = shown.reduce<[string, Row[]][]>((g, r) => {
    const last = g[g.length - 1];
    if (last && last[0] === dayKey(r.at)) last[1].push(r);
    else g.push([dayKey(r.at), [r]]);
    return g;
  }, []);
  const perDay = (k: string) => rows.filter((r) => dayKey(r.at) === k).length;
  const waits = rows.filter((r) => r.ans === "wait").length;
  const used = lastUsed(p);
  const myReads = reads.data?.agents.find((a) => a.who === name)?.reads ?? 0;
  const live = p.tokens.filter((t) => !t.revoked).length;
  const st = status(p);
  const pausedAt = p.paused_at ?? now;
  const meta = p.revoked ? <>{p.platform || "Platform not set"} · <b>revoked{p.revoked_at ? ` on ${shortDate(p.revoked_at)}` : ""} · no access</b></>
    : p.paused ? <>{p.platform || "Platform not set"} · paused by you {dayKey(pausedAt) === dayKey(now) ? `at ${hm(pausedAt)}` : `on ${shortDate(pausedAt)}`}</>
    : <>{p.platform || "Platform not set"} · {st}{canPropose(p.rights) && ` · ${trustWord(p.rights)}`}</>;

  if (bare) {
    const mine = (c: Card) => c.who === name;
    const asks = answers?.needs(mine);
    return (
      <div className="agx bare">
        <p className="agmeta">{meta}</p>
        {asks && asks.cards.length > 0 && <NeedsYou {...asks} now={now} />}
        <Commitments name={name} live={!p.revoked} now={now} onGave={onGave} />
        <Actions p={p} waits={waits} />
      </div>
    );
  }
  return (
    <div className="agx">
      <Back />
      <div className="one">
        <div className="mc">
          <div className="ahd">
            <Face actor={agent(name)} size={44} platform={p.platform} off={off(p)} />
            <div>
              <h1 tabIndex={-1}>{name}</h1>
              <p>{meta}</p>
              {p.proposed_by && <p>Proposed by {p.proposed_by === "owner" ? "you" : p.proposed_by} · approved {shortDate(p.created_at)}</p>}
            </div>
          </div>

          <Commitments name={name} live={!p.revoked} now={now} />

          <section className="sec" aria-labelledby="h-week">
            <div className="sh">
              <h2 id="h-week">This week</h2>
              <span>{shortDate(since)} – today · {plural(rows.length, "change")}{waits > 0 && ` · ${waitsW(waits)}`}</span>
              {rows.some((r) => r.ans !== "wait") && <Link className="tolg lnk in" to={`/ledger/commitments?by=${encodeURIComponent(name)}`}>Changed by {name} in the Ledger</Link>}
            </div>
            {week.isPending ? <State>Loading the week…</State>
              : week.isError ? <State retry={() => void week.refetch()}>Could not load the week: {week.error.message}</State>
              : !rows.length ? <p className="none">{used ? "No changes this week." : "Not used yet: no reads and no changes."}</p>
              : (
                <>
                  {days.map(([k, rs]) => (
                    <div key={k}>
                      <p className="day">{dayLabel(rs[0]!.at, now)} · {perDay(k)}</p>
                      <ul className="wk">
                        {rs.map((r) => {
                          const d = r.c && diffOf(r.c);
                          return (
                          <li key={r.key}>
                            <time>{hm(r.at)}</time>
                            <span>
                              <b>{r.ans === "wait" ? <Link to="/">{r.entry}</Link> : r.to ? <Link to={r.to}>{r.entry}</Link> : r.entry}</b>
                              <small>{r.verb}{d && <> · {d}</>}</small>
                            </span>
                            <span className={r.ans === "no" || r.ans === "not_same" ? "r no" : "r"}>
                              {r.ans === "wait" ? <Waits n={1}>Waits for you</Waits> : ANSWER[r.ans]}
                            </span>
                          </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))}
                  {rows.length > SHOW && (
                    <button type="button" className="lnk showall" onClick={() => setAll(!all)}>
                      {all ? "Show fewer" : `Show all ${rows.length} changes`}
                    </button>
                  )}
                  {week.data?.more && <p className="none">Only the newest 200 changes of the week are read here.</p>}
                </>
              )}
          </section>

          <section className="sec" aria-labelledby="h-rights">
            <div className="sh"><h2 id="h-rights">Rights</h2></div>
            {p.revoked ? (
              <div className="had">
                <p>Had: {rightsTrust(p.rights).toLowerCase()}. No access{p.revoked_at ? ` since ${shortDate(p.revoked_at)}, ${hm(p.revoked_at)}` : ""}.</p>
                <p>To use it again, <Link className="lnk in" to={`/agents/new?name=${encodeURIComponent(name)}`}>plug it in again</Link>.</p>
              </div>
            ) : <Rights p={p} />}
          </section>

          {!p.revoked && canPropose(p.rights) && (
            <section className="sec" aria-labelledby="h-trust">
              <div className="sh"><h2 id="h-trust">Trust</h2></div>
              <Trust p={p} />
            </section>
          )}
        </div>

        <aside className="props" aria-labelledby="h-props">
          <h2 id="h-props">Properties</h2>
          <dl>
            <dt>Plugged in</dt><dd>{shortDate(p.created_at)}</dd>
            <dt>Last active</dt><dd>{used ? ago(used, now) : "never"}</dd>
            <dt>This week</dt><dd>{plural(myReads, "read")} · {plural(rows.length, "change")}</dd>
            <dt>Tokens</dt><dd>{p.revoked ? "none live" : `${live} live`}</dd>
            {waits > 0 && <><dt>Waits for you</dt><dd><Waits n={waits}>{waits} on Home</Waits></dd></>}
          </dl>
          <Actions p={p} waits={waits} />
        </aside>
      </div>
    </div>
  );
}

/** What you gave this agent to do: its open commitments, each with its deadline and its last report, and a form
 *  that gives it one more. Ken runs nothing: the agent reads them with tasks(mine=true) at its next call. */
function Commitments({ name, live, now, onGave }: { name: string; live: boolean; now: number; onGave?: () => void }) {
  const owner = `principal:${name}`;
  const q = useQuery({ queryKey: ["tasks", "agent", name], queryFn: () => api.tasks("", owner) });
  const rows = q.data?.tasks ?? [];
  return (
    <section className="sec" aria-labelledby="h-cm">
      <div className="sh">
        <h2 id="h-cm">Commitments</h2>
        {rows.length > 0 && <span>{rows.length} open</span>}
      </div>
      {live && <Give name={name} owner={owner} onGave={onGave} />}
      {q.isPending ? <State>Loading the commitments…</State>
        : q.isError ? <State retry={() => void q.refetch()}>Could not load the commitments: {q.error.message}</State>
        : !rows.length ? <p className="none">No open commitments. An agent sees the ones you give it at its next call.</p>
        : (
          <ul className="wk cm">
            {rows.map((t) => {
              const due = dueLabel(t, now);
              const r = t.last_report;
              return (
                <li key={t.id}>
                  <span>
                    <b><EntryLink k={KINDS[0]!} name={t.id}>{t.text}</EntryLink></b>
                    <small>{r ? <>{r.what} · {dayLabel(parseLocal(r.when), now)}, {hm(parseLocal(r.when))}</> : "No report yet"}</small>
                  </span>
                  <span className={t.lane === "overdue" ? "r late" : "r"}>{due && `by ${due.replace(/^Today/, "today")}`}</span>
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}

/** Give the agent a commitment: your own write (provenance user), so the judge alone checks it. The field suggests
 *  your own open commitments: one picked by its exact text is passed on (assign_task), with its own deadline; any
 *  other text is a new one. The answer is the engine's own outcome: a card waits on Home, a queued write lands when
 *  the engine runs, any other says why. */
function Give({ name, owner, onGave }: { name: string; owner: string; onGave?: () => void }) {
  const qc = useQueryClient();
  const yours = (useQuery({ queryKey: ["tasks"], queryFn: () => api.tasks() }).data?.tasks ?? []).filter((t) => !t.owner);
  const list = useId();
  const [text, setText] = useState("");
  const [deadline, setDeadline] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const [today] = useState(() => dayKey(Date.now()));
  const pick = yours.find((t) => t.text === text.trim());
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return setSaid({ text: "Write what it should do." });
    setBusy(true);
    setSaid(null);
    (pick ? ledger.assign(pick.id, owner) : api.addTask(text.trim(), deadline, owner)).then((r) => {
      if (r.outcome === "task" || r.outcome === "assigned") {
        setText("");
        setDeadline("");
        setSaid({ text: `Given to ${name}. It sees it at its next call.` });
        onGave?.();
      } else if (r.outcome === "pending") setSaid({ text: "Ken asks you first: see Home." });
      else if (r.outcome === "queued") setSaid({ text: "Ken adds it when its engine runs." });
      else setSaid({ text: `Not given: ${r.text || r.outcome}.` });
    }, (e: Error) => setSaid({ text: `Not given: ${e.message}.` })).finally(() => {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["tasks"] });
      void qc.invalidateQueries({ queryKey: ["pending"] });   // a card it raised waits for you
    });
  };
  return (
    <form className="give" aria-label={`Give ${name} a commitment`} noValidate onSubmit={submit}>
      <label className="gt">Give {name} a commitment
        <input className="field" type="text" value={text} maxLength={500} placeholder="A new one, or one of yours"
          list={list} onChange={(e) => setText(e.target.value)} />
        <datalist id={list}>{yours.map((t) => <option key={t.id} value={t.text} />)}</datalist>
      </label>
      <label>Deadline, if any
        <input className="field" type="date" value={pick ? "" : deadline} min={today} disabled={!!pick}
          title={pick ? "It keeps its own deadline" : undefined} onChange={(e) => setDeadline(e.target.value)} />
      </label>
      <button type="submit" className="btn pri" disabled={busy}>Assign</button>
      <Status said={said} />
    </form>
  );
}

function Back() {
  return <div className="agbar"><Link className="back" to="/agents"><Icon name="go" />Agents</Link></div>;
}

/** The rights table. Every flip saves at once and says so, with Undo; a failed save says what is still true. */
function Rights({ p }: { p: Principal }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const name = p.id;
  const save = (next: string[], f: Flip, before: string[]) => {
    const what = f.verb === "read" ? "read" : "propose";
    if (!next.some((r) => r === "read" || r === "propose" || r.startsWith("read:") || r.startsWith("propose:"))) {
      return setSaid({ text: "Keep at least one right on. To stop this agent, revoke it." });
    }
    setBusy(true);
    tokens.setRights(name, next).then(
      (r) => {
        qc.setQueryData<Principal[]>(["tokens"], (old) => old?.map((x) => (x.id === name ? { ...x, rights: r.rights } : x)));
        setSaid({
          text: `Saved. ${name} ${f.on ? "can" : "cannot"} ${what} ${where(f)} from now on.`,
          act: { label: "Undo", run: () => undo(before) },
        });
      },
      (e: Error) => setSaid({
        text: `Not saved: ${e.message}. ${name} ${f.on ? "still cannot" : "can still"} ${what} ${where(f)}.`,
        act: { label: "Try again", run: () => save(next, f, before) },
      }),
    ).finally(() => setBusy(false));
  };
  const undo = (before: string[]) => {
    setBusy(true);
    tokens.setRights(name, before).then(
      (r) => {
        qc.setQueryData<Principal[]>(["tokens"], (old) => old?.map((x) => (x.id === name ? { ...x, rights: r.rights } : x)));
        setSaid({ text: "Undone." });
      },
      (e: Error) => setSaid({ text: `Not undone: ${e.message}.`, act: { label: "Try again", run: () => undo(before) } }),
    ).finally(() => setBusy(false));
  };
  return (
    <>
      <div className="rg2">
        <RightsTable name={name} rights={p.rights} disabled={busy} onFlip={(next, f) => save(next, f, p.rights)} />
        <div className="mean">
          <p><b>Read:</b> it can see these in your ledger.</p>
          <p><b>Propose:</b> it can suggest changes. Trust, below, says which ones wait for you on Home.</p>
          <p>A change counts at once, for every token of this agent. Click Read or Propose to switch the whole column.</p>
        </div>
      </div>
      {/grok/i.test(p.platform ?? "") && canRead(p.rights) && <p className="warn"><Icon name="alert" />{WEB_READ}</p>}
      <Status said={said} />
    </>
  );
}

/** Trust: Asks first, the engine's rule for an agent's own token (each change it proposes is a card), or Auto, which
 *  only the `as-owner` right gives (it writes as you, through Ken's judge). The page only tightens: Asks first takes
 *  `as-owner` away, with Undo. Auto for an agent is not built: the engine has no rule that applies its changes alone. */
function Trust({ p }: { p: Principal }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const auto = p.rights.includes("as-owner");
  const save = (next: string[], before: string[], undo = false) => {
    setBusy(true);
    tokens.setRights(p.id, next).then(
      (r) => {
        qc.setQueryData<Principal[]>(["tokens"], (old) => old?.map((x) => (x.id === p.id ? { ...x, rights: r.rights } : x)));
        setSaid(undo ? { text: "Undone." }
          : { text: `Saved. ${p.id} asks you first for every change.`, act: { label: "Undo", run: () => save(before, next, true) } });
      },
      (e: Error) => setSaid({
        text: undo ? `Not undone: ${e.message}.` : `Not saved: ${e.message}. ${p.id} still writes as you.`,
        act: { label: "Try again", run: () => save(next, before, undo) },
      }),
    ).finally(() => setBusy(false));
  };
  return (
    <>
      <div className="trust" role="radiogroup" aria-label={`Trust for ${p.id}`}>
        <button type="button" role="radio" aria-checked={!auto} disabled={busy || !auto}
          onClick={() => save(p.rights.filter((r) => r !== "as-owner"), p.rights)}>
          <span className="rd" />
          <span><b>Asks first</b><small>Every change comes to you as a card. Only a time slot it plans for a commitment is set at once.</small></span>
        </button>
        <button type="button" role="radio" aria-checked={auto} disabled={!auto}>
          <span className="rd" />
          <span>
            <b>Auto</b>
            <small>{auto ? "It writes as you (the as-owner right): Ken's judge checks each change, as for your own apps. Its changes count as yours."
              : "Not built yet for an agent: no rule lets its routine changes apply without your yes."}</small>
          </span>
        </button>
      </div>
      <Status said={said} />
    </>
  );
}

/** Replace the token and Revoke…, each with a confirm in place: the first answer that keeps things has the focus,
 *  and Esc keeps them. */
function Actions({ p, waits }: { p: Principal; waits: number }) {
  const qc = useQueryClient();
  const [ask, setAsk] = useState<"revoke" | "replace" | null>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const [made, setMade] = useState<string | null>(null);
  const [first, setFirst] = useState(false);          // the token just made is the agent's first: nothing to replace
  const [show, setShow] = useState(false);
  const [plat, label] = platOf(p.platform);
  const fresh = !p.tokens.some((t) => !t.revoked);   // no live token yet (an agent from a card you proposed): make one
  const keep = useRef<HTMLButtonElement>(null);
  const opener = useRef<"revoke" | "replace">("revoke");
  const box = useRef<HTMLDivElement>(null);
  const gone = useRef<HTMLParagraphElement>(null);
  const back = useRef(false);
  useEffect(() => {
    if (ask) keep.current?.focus();
    else if (back.current) box.current?.querySelector<HTMLButtonElement>(`[data-a="${opener.current}"]`)?.focus();   // Keep or Esc
    back.current = false;
  }, [ask]);
  useEffect(() => {
    if (p.revoked && said) gone.current?.focus();   // the confirm went: the focus goes to what happened
  }, [p.revoked, said]);
  const cancel = () => {
    back.current = true;
    setAsk(null);
  };
  const open = (a: "revoke" | "replace") => {
    opener.current = a;
    setSaid(null);
    setAsk(a);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && ask) {
      e.preventDefault();
      cancel();
    }
  };

  // Pause and Resume save at once and say so, with Undo: the agent's tokens, rights and data stay
  const pause = (on: boolean, undo = false) => {
    setBusy(true);
    setSaid(null);
    tokens.setPaused(p.id, on).then(
      () => {
        qc.setQueryData<Principal[]>(["tokens"], (old) => old?.map((x) => (x.id === p.id ? { ...x, paused: on, paused_at: on ? Date.now() : null } : x)));
        void qc.invalidateQueries({ queryKey: ["tokens"] });
        setSaid(undo ? { text: "Undone." } : {
          text: on ? `Paused. ${p.id} cannot read or propose until you resume it.` : `Resumed. ${p.id} can read and propose again.`,
          act: { label: "Undo", run: () => pause(!on, true) },
        });
      },
      (e: Error) => setSaid({
        text: `${on ? "Not paused" : "Not resumed"}: ${e.message}. ${p.id} ${on ? "can still read and propose" : "is still paused"}.`,
        act: { label: "Try again", run: () => pause(on, undo) },
      }),
    ).finally(() => setBusy(false));
  };

  const revoke = () => {
    setBusy(true);
    tokens.revoke(p.id).then(
      () => {
        const at = Date.now();
        qc.setQueryData<Principal[]>(["tokens"], (old) => old?.map((x) => (x.id === p.id ? { ...x, revoked: true, revoked_at: at } : x)));
        void qc.invalidateQueries({ queryKey: ["tokens"] });
        setAsk(null);
        setSaid({ text: `Revoked at ${hm(at)}. ${p.id} has no access. What it added stays.` });
      },
      (e: Error) => setSaid({ text: `Not revoked: ${e.message}. ${p.id} still has its access.`, act: { label: "Try again", run: revoke } }),
    ).finally(() => setBusy(false));
  };

  // one new token with the same rights, then every other live token of this agent stops
  const replace = async () => {
    setBusy(true);
    try {
      const r = await tokens.add({ name: p.id });
      setAsk(null);
      setMade(r.token);       // it exists now: show it, also when an old token could not be stopped
      setFirst(fresh);
      if (fresh) {
        setSaid({ text: `Made the token of ${p.id}. Ken shows it one time.` });
        return;
      }
      try {
        const mine = (await tokens.list()).find((x) => x.id === p.id)?.tokens ?? [];
        await Promise.all(mine.filter((t) => !t.revoked && t.id !== r.id).map((t) => tokens.revoke(p.id, t.id)));
        setSaid({ text: `Replaced the token of ${p.id}. The old token does not work now.` });
      } catch (e) {
        setSaid({ text: `An old token of ${p.id} still works: ${(e as Error).message}. Replace the token again.` });
      }
    } catch (e) {
      setSaid({ text: fresh ? `Not made: ${(e as Error).message}. ${p.id} has no token yet.` : `Not replaced: ${(e as Error).message}. The old token still works.`,
        act: { label: "Try again", run: () => void replace() } });
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["tokens"] });
    }
  };
  const close = () => {
    setMade(null);
    setShow(false);
  };

  if (p.revoked) {
    return (
      <p className="rv" role="status" tabIndex={-1} ref={gone}>
        {said?.text ?? `Revoked${p.revoked_at ? ` on ${shortDate(p.revoked_at)}` : ""}. ${p.id} has no access. What it added stays.`}
      </p>
    );
  }
  return (
    <div className="acts" ref={box} onKeyDown={onKey}>
      {ask === "revoke" ? (
        <div className="rv" role="group" aria-label={`Revoke ${p.id}?`}>
          <p><b>{p.id} loses access at once:</b> it can no longer read or propose. What it already added stays.
            {waits > 0 && ` Its ${waits === 1 ? "open proposal still waits" : `${waits} open proposals still wait`} for you on Home.`}</p>
          <div className="row">
            <button type="button" className="btn danger" disabled={busy} onClick={revoke}>Revoke</button>
            <button ref={keep} type="button" className="btn" onClick={cancel}>Keep</button>
          </div>
        </div>
      ) : ask === "replace" ? (
        <div className="rv" role="group" aria-label={`Replace the token of ${p.id}?`}>
          <p>The old token stops at once. Ken shows the new token one time.</p>
          <div className="row">
            <button type="button" className="btn pri" disabled={busy} onClick={() => void replace()}>Replace</button>
            <button ref={keep} type="button" className="btn" onClick={cancel}>Keep</button>
          </div>
        </div>
      ) : (
        <div className="row">
          <button type="button" className="btn" disabled={busy} onClick={() => pause(!p.paused)}>{p.paused ? "Resume" : "Pause"}</button>
          {fresh ? <button type="button" className="btn pri" data-a="replace" disabled={busy} onClick={() => void replace()}>Make its token</button>
            : <button type="button" className="btn" data-a="replace" onClick={() => open("replace")}>Replace the token</button>}
          <button type="button" className="btn" data-a="revoke" onClick={() => open("revoke")}>Revoke…</button>
        </div>
      )}
      <Status said={said} />
      <Peek open={made !== null} onOpenChange={(o) => !o && close()} kicker="Token" title={`New token for ${p.id}`}
        fallback={() => box.current?.querySelector<HTMLButtonElement>('[data-a="replace"]') ?? null}
        footer={<button type="button" className="btn" onClick={close}>Done</button>}>
        <p className="note">Shown once: Ken keeps only a fingerprint. Copy it now. Put it where {p.id} runs{first ? "" : ", in place of the old token"}.</p>
        <TokenRow token={made} show={show} onShow={setShow} />
        <h3>{label} setup</h3>
        <Setup plat={plat} name={p.id} token={made} show={show} />
      </Peek>
    </div>
  );
}
