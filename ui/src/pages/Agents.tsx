// Agents: each agent with its own token, its rights and what it did this week. Tokens live here:
// Plug in makes one (PlugIn.tsx), Replace the token makes a new one for a lost one, Revoke stops the agent.
// The data: GET /tokens (owner only), changes(since Monday) for the writes and the yes count, reads(since
// Monday), and pending for what waits.
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { type Card, type Change, type Principal, api, tokens } from "../api";
import { RightsGrid, WEB_READ, canRead, rightsLine, toggle, type Verb } from "../agents/rights";
import { Face, Icon, Peek, State, toast } from "../parts";
import { kindOfNoun } from "../ledger/data";
import { ago, dayLabel, dayKey, hm, isoLocal, parseLocal, shortDate, weekStart } from "../time";
import { Setup, TokenRow, platOf } from "./PlugIn";
import "../screens.css";

const agent = (id: string) => ({ key: id, kind: "agent" as const, name: id });
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`;

export function lastUsed(p: Principal): number | null {
  return Math.max(0, ...p.tokens.map((t) => t.last_used_at ?? 0)) || null;
}

/** A dot and a word. "Active" means its token works and it has called; never "online now". */
export function status(p: Principal): { cls: string; text: string } {
  if (p.revoked) return { cls: "gone", text: "Revoked" };
  if (!p.tokens.some((t) => !t.revoked)) return { cls: "gone", text: "No live token" };
  return lastUsed(p) ? { cls: "", text: "Active" } : { cls: "planned", text: "Not used yet" };
}

function Status({ p }: { p: Principal }) {
  const s = status(p);
  return <span className={`stt ${s.cls}`}>{s.text}</span>;
}

/** The week's changes, shared by the list and an agent's page: one read, cached. */
function useWeek(now: number) {
  const since = weekStart(now);
  return useQuery({ queryKey: ["changes", "week", since], queryFn: () => api.changes(isoLocal(since)) });
}

/** What a change did, on one line under it: "Status Open → Done", or "New" and what it holds. */
export function Diff({ c }: { c: Change }) {
  const now = c.field === "Deadline" && c.now ? `${shortDate(parseLocal(c.now))}, ${hm(parseLocal(c.now))}` : c.now;
  if (c.change === "created") return now ? <span className="df"><span className="nw">New</span><span className="v">{now}</span></span> : null;
  if (!now && !c.was) return null;
  return (
    <span className="df">
      {c.field && <span>{c.field}</span>}
      {c.was && <><del>{c.was}</del><Icon name="arrow" /></>}
      {now && <ins>{now}</ins>}
    </span>
  );
}

export function Agents() {
  const [now] = useState(Date.now);
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const week = useWeek(now);
  const all = [...(list.data ?? [])].sort((a, b) => (lastUsed(b) ?? 0) - (lastUsed(a) ?? 0));
  const ps = all.filter((p) => !p.revoked);
  const gone = all.filter((p) => p.revoked).sort((a, b) => (b.revoked_at ?? 0) - (a.revoked_at ?? 0));
  const counts = Object.entries(all.reduce<Record<string, number>>((o, p) => {
    const t = status(p).text.toLowerCase();
    return { ...o, [t]: (o[t] ?? 0) + 1 };
  }, {}));
  const c = week.data?.counts;
  return (
    <div className="wpage">
      <div className="ph">
        <h1>Agents</h1>
        <span className="sp" />
        <Link className="btn pri" to="/agents/new"><Icon name="plus" />Plug in an agent</Link>
        {all.length > 0 && <p className="sub">{counts.map(([t, n]) => `${n} ${t}`).join(" · ")}</p>}
      </div>
      {list.isPending ? <State>Loading the agents…</State>
        : list.isError ? <State retry={() => void list.refetch()}>Could not load the agents: {list.error.message}</State>
        : !all.length ? (
          <div className="empty">
            <p><b>No agents yet.</b> Plug in your first one: Claude Code, Paperclip, Grok, Codex, n8n or any MCP client.
              Each agent gets its own token and its own rights, and every change it makes shows its name.</p>
          </div>
        ) : (
          <>
          {ps.length > 0 ? (
          <div className="agrid">
            {ps.map((p) => {
              const used = lastUsed(p);
              const writes = c?.by_who?.[p.id] ?? 0;
              const yes = c?.answers?.[p.id]?.yes ?? 0;
              return (
                <Link key={p.id} className={`card acard${status(p).cls === "gone" ? " off" : ""}`} to={`/agents/${encodeURIComponent(p.id)}`}>
                  <span className="top">
                    <Face actor={agent(p.id)} size={56} platform={p.platform} off={status(p).cls === "gone"} />
                    <span className="x">
                      <b>{p.id}</b>
                      <span className="p">{p.platform || "Platform not set"} · <Status p={p} /></span>
                    </span>
                  </span>
                  <span className="rts">{rightsLine(p.rights)}</span>
                  <span className="ft">
                    <span>{week.isPending ? "This week: …" : `${plural(writes, "write")} · ${yes} yes this week`}</span>
                    <span title="Last used">{used ? ago(used, now) : "Never used"}</span>
                  </span>
                </Link>
              );
            })}
          </div>
          ) : <p className="dim">No live agent. Plug one in.</p>}
          {gone.length > 0 && (
            <section className="gone" aria-labelledby="h-gone">
              <h2 className="sec" id="h-gone">Revoked <span className="n">{gone.length}</span></h2>
              <ul>
                {gone.map((p) => (
                  <li key={p.id}>
                    <Link to={`/agents/${encodeURIComponent(p.id)}`}>
                      <Face actor={agent(p.id)} size={24} off />
                      <b>{p.id}</b>
                      <span className="dim">{p.platform || "Platform not set"}</span>
                      <span className="dim">{p.revoked_at ? `Revoked ${shortDate(p.revoked_at)}` : "Revoked"}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
          </>
        )}
    </div>
  );
}

const VERB: Record<string, string> = {
  created: "Added", updated: "Updated", done: "Marked done", dropped: "Dropped", rescheduled: "Moved the deadline",
  assigned: "Assigned", linked: "Linked", unlinked: "Unlinked", forgotten: "Forgot", answered: "Proposed",
};
const ANSWER: Record<string, string> = { no: "You said no", not_same: "You said not the same", failed: "Could not apply" };

type Row = { key: string; at: number; entry: string; verb: string; st: string; wait?: boolean; c?: Change; to?: string };

/** The entry's page in the Ledger: a commitment by its id, a record by its name. */
export function entryLink(c: Pick<Change, "kind" | "entry" | "task_id">): string | undefined {
  const k = kindOfNoun(c.kind);
  return k && (c.kind !== "tasks" || c.task_id) ? `/ledger/${k.seg}/${encodeURIComponent(c.task_id ?? c.entry)}` : undefined;
}

/** This agent's week: its writes (a yes on its card is that write: "You said yes"), its proposals you said
 *  no to, and its cards that wait. */
function weekRows(name: string, changes: Change[], cards: Card[]): Row[] {
  const rows: Row[] = [];
  changes.forEach((c, i) => {
    if (c.who === name && c.change !== "answered") {
      rows.push({ key: `c${i}`, at: parseLocal(c.at), entry: c.entry, verb: VERB[c.change] ?? c.change,
        st: c.card_id ? "You said yes" : "Applied", c, to: entryLink(c) });
    } else if (c.change === "answered" && c.raised_by === name && c.answer !== "yes") {
      rows.push({ key: `c${i}`, at: parseLocal(c.at), entry: c.entry, verb: "Proposed", st: ANSWER[c.answer ?? ""] ?? c.answer ?? "" });
    }
  });
  cards.filter((c) => c.who === name).forEach((c) => {
    rows.push({ key: c.card_id, at: c.at ? parseLocal(c.at) : Date.now(), entry: c.subject || c.title, verb: "Proposed", st: "Waits for you", wait: true });
  });
  return rows.sort((a, b) => b.at - a.at);
}

export function AgentPage() {
  const name = useParams().name ?? "";
  const qc = useQueryClient();
  const [now] = useState(Date.now);
  const since = weekStart(now);
  const list = useQuery({ queryKey: ["tokens"], queryFn: tokens.list });
  const week = useWeek(now);
  const reads = useQuery({ queryKey: ["reads", "week", since], queryFn: () => api.reads(isoLocal(since)) });
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const [busy, setBusy] = useState(false);
  const p = list.data?.find((x) => x.id === name);

  if (list.isPending) return <div className="wpage"><Back /><State>Loading {name}…</State></div>;
  if (list.isError) return <div className="wpage"><Back /><State retry={() => void list.refetch()}>Could not load the agents: {list.error.message}</State></div>;
  if (!p) {
    return (
      <div className="wpage">
        <Back />
        <h1>{name}</h1>
        <p className="dim">No agent with a token has this name. An agent from the engine's config file (http.agent_tokens) shows only in its changes.</p>
      </div>
    );
  }

  const rows = weekRows(name, week.data?.changes ?? [], cards.data ?? []);
  const days = rows.reduce<[string, Row[]][]>((g, r) => {
    const k = dayKey(r.at);
    const last = g[g.length - 1];
    if (last && last[0] === k) last[1].push(r);
    else g.push([k, [r]]);
    return g;
  }, []);
  const waits = (cards.data ?? []).filter((c) => c.who === name).length;
  const used = lastUsed(p);
  const myReads = reads.data?.agents.find((a) => a.who === name)?.reads ?? 0;
  const writes = week.data?.counts?.by_who?.[name] ?? 0;
  const live = p.tokens.filter((t) => !t.revoked).length;
  const warn = canRead(p.rights) && !p.revoked;

  const flip = (verb: Verb, kind: string) => {
    const next = toggle(p.rights, verb, kind);
    if (!next.length) return toast("Keep at least one right on. To stop this agent, revoke it.");
    setBusy(true);
    tokens.setRights(name, next).then(
      (r) => {
        qc.setQueryData<Principal[]>(["tokens"], (old) => old?.map((x) => (x.id === name ? { ...x, rights: r.rights } : x)));
        toast(`Saved: ${name} ${rightsLine(r.rights).charAt(0).toLowerCase()}${rightsLine(r.rights).slice(1)}.`);
      },
      (e: Error) => toast(`Could not change the rights: ${e.message}`),
    ).finally(() => setBusy(false));
  };

  return (
    <div className="ag2">
      <div className="mc">
        <Back />
        <div className="ahead">
          <Face actor={agent(name)} size={72} platform={p.platform} off={status(p).cls === "gone"} />
          <div>
            <h1>{name}</h1>
            <span className="p">{p.platform || "Platform not set"} · <Status p={p} /></span>
          </div>
        </div>

        <h2 className="sec">This week <span className="n">{shortDate(since)} – today · {plural(rows.length, "change")}</span></h2>
        {week.isPending ? <State>Loading the week…</State>
          : week.isError ? <State retry={() => void week.refetch()}>Could not load the week: {week.error.message}</State>
          : !rows.length ? <p className="dim">{used ? "No changes this week." : "Not used yet: no reads and no changes."}</p>
          : (
            <div className="wk">
              {days.map(([k, rs]) => (
                <section key={k}>
                  <h3>{dayLabel(rs[0]!.at, now)} <span className="n">{rs.length}</span></h3>
                  <ul>
                    {rs.map((r) => (
                      <li key={r.key} className="wr">
                        <time>{hm(r.at)}</time>
                        <span className="x">
                          {r.to ? <Link to={r.to}>{r.entry}</Link> : <b>{r.entry}</b>}
                          <span className="dim">{r.verb}</span>
                          {r.c && <Diff c={r.c} />}
                        </span>
                        {r.wait ? <Link className="st w" to="/">Waits for you</Link> : <span className="st">{r.st}</span>}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
              {week.data?.more && <p className="dim">Only the newest 200 changes of the week are read here.</p>}
            </div>
          )}

        <h2 className="sec">Rights</h2>
        <RightsGrid name={name} rights={p.rights} disabled={p.revoked || busy} onToggle={flip} />
        <p className="dim rgn stk">
          <span className={p.revoked ? "off" : undefined} aria-hidden={p.revoked}>A change counts at once, for every token of this agent.</span>
          <span className={p.revoked ? undefined : "off"} aria-hidden={!p.revoked}>Revoked: its rights no longer count.</span>
        </p>
        {/grok/i.test(p.platform ?? "") && <p className="rgn stk"><span className={warn ? "late" : "late off"} aria-hidden={!warn}>{WEB_READ}</span></p>}
      </div>

      <aside className="props" aria-labelledby="h-props">
        <h2 id="h-props">Properties</h2>
        <dl>
          <dt>Platform</dt><dd>{p.platform || "Not set"}</dd>
          <dt>Status</dt><dd><Status p={p} /></dd>
          <dt>Last used</dt><dd>{used ? ago(used, now) : "Never"}</dd>
          <dt>Plugged in</dt><dd>{shortDate(p.created_at)}</dd>
          <hr />
          <dt>Tokens</dt><dd>{p.revoked ? "Revoked" : `${live} live`}</dd>
          <dt>This week</dt><dd>{plural(myReads, "read")} · {plural(writes, "write")}</dd>
          {waits > 0 && <><dt>Waiting</dt><dd><Link to="/">{waits} {waits === 1 ? "needs" : "need"} you</Link></dd></>}
        </dl>
        <div className="act2">
          <Replace p={p} />
          <Revoke p={p} />
        </div>
      </aside>
    </div>
  );
}

function Back() {
  return <Link className="back" to="/agents"><Icon name="go" />Agents</Link>;
}

/** Replace the token, for a token that is lost: one new token with the same rights, then every other live token
 *  of this agent stops. The confirm and the new token (shown once, with its setup) float over the page. */
function Replace({ p }: { p: Principal }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const [show, setShow] = useState(false);
  const [plat, label] = platOf(p.platform);
  const btn = useRef<HTMLButtonElement>(null);
  const go = async () => {
    setBusy(true);
    try {
      const r = await tokens.add({ name: p.id });
      setOpen(false);
      btn.current?.focus();   // the confirm goes: the peek opens from this button, and gives the focus back to it
      setMade(r.token);       // it exists now: show it, also when an old token could not be stopped
      try {
        const mine = (await tokens.list()).find((x) => x.id === p.id)?.tokens ?? [];
        await Promise.all(mine.filter((t) => !t.revoked && t.id !== r.id).map((t) => tokens.revoke(p.id, t.id)));
        toast(`Replaced the token of ${p.id}. The old token does not work now.`);
      } catch (e) {
        toast(`An old token of ${p.id} still works: ${(e as Error).message}. Replace the token again.`);
      }
    } catch (e) {
      toast(`Could not replace the token of ${p.id}: ${(e as Error).message}`);
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["tokens"] });
    }
  };
  const close = () => { setMade(null); setShow(false); };
  return (
    <>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button ref={btn} type="button" className={p.revoked ? "btn off" : "btn"} disabled={p.revoked}
            aria-hidden={p.revoked}>Replace the token</button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content className="pop confirm" role="alertdialog" aria-label={`Replace the token of ${p.id}`} side="bottom"
            align="start" sideOffset={8} collisionPadding={16}>
            <p>The old token stops at once. Ken shows the new token one time.</p>
            <div className="inl">
              <button type="button" className="btn sm pri" disabled={busy} onClick={() => void go()}>Replace</button>
              <Popover.Close className="btn sm">Keep</Popover.Close>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <Peek open={made !== null} onOpenChange={(o) => !o && close()} kicker="Token" title={`New token for ${p.id}`}
        footer={<button type="button" className="btn sm" onClick={close}>Done</button>}>
        <p className="note">Shown once: Ken keeps only a fingerprint. Copy it now. Put it where {p.id} runs, in place of the old token.</p>
        <TokenRow token={made} show={show} onShow={setShow} />
        <h3>{label} setup</h3>
        <Setup plat={plat} name={p.id} token={made} show={show} />
      </Peek>
    </>
  );
}

/** Revoke, with a confirm that floats over the page: a click never moves anything. */
function Revoke({ p }: { p: Principal }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const go = () => {
    setBusy(true);
    tokens.revoke(p.id).then(
      () => {
        qc.setQueryData<Principal[]>(["tokens"], (old) => old?.map((x) => (x.id === p.id ? { ...x, revoked: true } : x)));
        void qc.invalidateQueries({ queryKey: ["tokens"] });
        setOpen(false);
        toast(`Revoked ${p.id}. Its token stops at once.`);
      },
      (e: Error) => toast(`Could not revoke ${p.id}: ${e.message}`),
    ).finally(() => setBusy(false));
  };
  return (
    <div className="stk">
      <span className={p.revoked ? "stt gone" : "stt gone off"} aria-hidden={!p.revoked}>Revoked</span>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button type="button" className={p.revoked ? "btn danger off" : "btn danger"} disabled={p.revoked}
            aria-hidden={p.revoked}>Revoke</button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content className="pop confirm" role="alertdialog" aria-label={`Revoke ${p.id}`} side="bottom" align="start"
            sideOffset={8} collisionPadding={16}>
            <p>Its token stops at once. What it wrote stays.</p>
            <div className="inl">
              <button type="button" className="btn sm danger" disabled={busy} onClick={go}>Revoke</button>
              <Popover.Close className="btn sm">Keep</Popover.Close>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
