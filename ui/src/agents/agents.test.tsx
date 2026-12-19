// @vitest-environment jsdom
// Agents, an agent's page, Replace the token, Revoke and Plug in, with the engine's tools and token routes mocked.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Commitment, type Principal, api, tokens } from "../api";
import { ledger } from "../ledger/data";
import { AgentPage, Agents } from "../pages/Agents";
import { PlugIn } from "../pages/PlugIn";
import { Toasts } from "../parts";
import { dayLabel, isoLocal, parseLocal } from "../time";
import { rightsLine, toggle, toggleAll } from "./rights";

vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), changes: vi.fn(), reads: vi.fn(), tasks: vi.fn(), addTask: vi.fn() },
  tokens: { list: vi.fn(), add: vi.fn(), setRights: vi.fn(), setPaused: vi.fn(), revoke: vi.fn() },
}));
const mapi = vi.mocked(api);
const mtok = vi.mocked(tokens);

const NOW = Date.now();
const TOKEN = "kt_••••";     // a placeholder: the real one is 43 random characters
const agent = (id: string, more: Partial<Principal> = {}): Principal => ({
  id, rights: ["read", "propose"], revoked: false, platform: "Claude Code", created_at: NOW - 86_400_000, revoked_at: null,
  tokens: [{ id: "ab12cd34", revoked: false, last_used_at: NOW - 4 * 60_000 }], ...more,
});

function show(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/agents" element={<Agents />} />
          <Route path="/agents/new" element={<PlugIn />} />
          <Route path="/agents/:name" element={<AgentPage />} />
        </Routes>
        <Toasts />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const task = (id: string, text: string, more: Partial<Commitment> = {}): Commitment => ({
  id, text, lane: "someday", deadline: null, project: null, owner: "writer", owner_type: "agent", last_report: null, ...more,
});

beforeEach(() => {
  vi.resetAllMocks();
  mapi.tasks.mockResolvedValue({ tasks: [], open_questions: 0 });
  mapi.pending.mockResolvedValue([]);
  mapi.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [{ who: "writer", reads: 14 }] });
  mapi.changes.mockResolvedValue({
    since: isoLocal(NOW),
    changes: [
      { entry: "X post format", kind: "preferences", change: "updated", who: "writer", by: "agent", at: isoLocal(NOW - 3_600_000), card_id: "k1",
        was: "Threads of 3", now: "One post, one ask" },
      { entry: "Mira Okafor", kind: "people", change: "answered", who: "owner", by: "owner", at: isoLocal(NOW - 1_800_000), answer: "no", raised_by: "writer" },
      { entry: "Ken GTM", kind: "projects", change: "updated", who: "builder", by: "agent", at: isoLocal(NOW - 600_000) },
    ],
    counts: { by_kind: { preferences: 1, people: 1, projects: 1 }, by_who: { writer: 1, owner: 1, builder: 1 }, answers: { writer: { yes: 1, no: 1 } } },
  });
});
afterEach(cleanup);

describe("rights", () => {
  it("flips one kind, and every kind on is the plain right", () => {
    const less = toggle(["read", "propose"], "read", "people");
    expect(less).toContain("propose");
    expect(less).not.toContain("read");
    expect(less).not.toContain("read:people");
    expect(less.filter((r) => r.startsWith("read:"))).toHaveLength(7);       // every other kind, decisions too
    expect(toggle(less, "read", "people").sort()).toEqual(["propose", "read"]);
    expect(toggleAll(less, "read", true).sort()).toEqual(["propose", "read"]);
    expect(toggleAll(["read", "propose:tasks"], "read", false)).toEqual(["propose:tasks"]);
    expect(rightsLine(["propose"])).toBe("Write-only · no reads");
    expect(rightsLine(["read:preferences", "propose:tasks", "decide"])).toBe("Reads rules · proposes commitments · answers cards");
  });
});

describe("Agents", () => {
  it("lists each agent in one table: platform, status, rights, the week's rows and what waits", async () => {
    mtok.list.mockResolvedValue([agent("writer", { platform: "Paperclip" }), agent("old", { revoked: true, revoked_at: NOW - 86_400_000, platform: "Grok" })]);
    mapi.pending.mockResolvedValue([{ card_id: "w1", question: "?", kind: "people.ines", title: "New person", subject: "Ines", at: isoLocal(NOW - 60_000), who: "writer",
      show: { question: "Add Ines?", yes: "Yes", no: "No", done: ["Added Ines", "Did not add Ines"] } }]);
    show("/agents");
    const row = (await screen.findByRole("link", { name: "writer" })).closest("tr")!;
    expect(screen.getByRole("link", { name: "writer" }).getAttribute("href")).toBe("/agents/writer");
    expect(within(row).getByText("Paperclip · active")).toBeTruthy();
    expect(within(row).getByText("Reads all · proposes all · asks first")).toBeTruthy();
    expect(await within(row).findByText("3 changes · 1 yes · 1 no")).toBeTruthy();    // the same rows as its page
    expect(within(row).getByRole("link", { name: "1 waits for you on Home" }).getAttribute("href")).toBe("/");
    expect(screen.getByText("1 active · 1 revoked")).toBeTruthy();
    const gone = screen.getByRole("link", { name: "old" }).closest("tr")!;          // revoked: last, no rights
    expect(within(gone).getByText("Grok · revoked")).toBeTruthy();
    expect(within(gone).getByText("no access")).toBeTruthy();
    expect(screen.getAllByRole("row").at(-1)).toBe(gone);
  });

  it("shows a paused agent as paused, in the counts and in its row", async () => {
    mtok.list.mockResolvedValue([agent("writer"), agent("coder", { paused: true, paused_at: NOW - 86_400_000, platform: "Paperclip" })]);
    show("/agents");
    const row = (await screen.findByRole("link", { name: "coder" })).closest("tr")!;
    expect(within(row).getByText("Paperclip · paused")).toBeTruthy();
    expect(screen.getByText("1 active · 1 paused")).toBeTruthy();
  });

  it("says how many open commitments each agent owns, and nothing when it owns none", async () => {
    mtok.list.mockResolvedValue([agent("writer", { platform: "Paperclip" }), agent("coder", { platform: "Paperclip" })]);
    mapi.tasks.mockResolvedValue({ open_questions: 0, tasks: [task("t1", "Draft the launch post"), task("t2", "Reply to the thread"),
      task("t3", "Call the printer", { owner: "writer", owner_type: "person" }), task("t4", "Pay the invoice", { owner: null, owner_type: null })] });
    show("/agents");
    const row = (await screen.findByRole("link", { name: "writer" })).closest("tr")!;
    expect(await within(row).findByText("Paperclip · active · 2 open commitments")).toBeTruthy();   // a person called writer: not its
    expect(within(screen.getByRole("link", { name: "coder" }).closest("tr")!).getByText("Paperclip · active")).toBeTruthy();
  });

  it("says what to do when there is no agent yet", async () => {
    mtok.list.mockResolvedValue([]);
    show("/agents");
    expect(await screen.findByText("No agents yet.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Plug in an agent/ }).getAttribute("href")).toBe("/agents/new");
  });
});

describe("An agent's page", () => {
  it("shows its week and changes a right with PATCH, then Undo puts it back", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    mtok.setRights.mockResolvedValueOnce({ name: "writer", rights: ["propose", "read:assets"] }).mockResolvedValue({ name: "writer", rights: ["read", "propose"] });
    show("/agents/writer");
    expect(await screen.findByText("X post format")).toBeTruthy();          // its own write, through a card
    expect(screen.getByText("Threads of 3").tagName).toBe("DEL");           // what it changed, after the verb
    expect(screen.getByText("One post, one ask").tagName).toBe("INS");
    expect(screen.getByText("You said yes")).toBeTruthy();
    expect(screen.getByText("You said no")).toBeTruthy();                   // its proposal you turned down
    expect(screen.queryByText("Ken GTM")).toBeNull();                       // another agent's change
    expect(screen.getByText("14 reads · 2 changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Read commitments" }));
    await waitFor(() => expect(mtok.setRights).toHaveBeenCalledTimes(1));
    const [name, rights] = mtok.setRights.mock.calls[0]!;
    expect(name).toBe("writer");
    expect(rights).toContain("propose");
    expect(rights).not.toContain("read:tasks");
    expect(await screen.findByText(/^Saved\. writer cannot read commitments from now on\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Read commitments" })).toHaveProperty("ariaPressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mtok.setRights).toHaveBeenLastCalledWith("writer", ["read", "propose"]));
    expect(await screen.findByText("Undone.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Read commitments" })).toHaveProperty("ariaPressed", "true");
  });

  it("switches a whole column from its head", async () => {
    mtok.list.mockResolvedValue([agent("writer", { rights: ["read:people", "propose"] })]);
    mtok.setRights.mockResolvedValue({ name: "writer", rights: ["read", "propose"] });
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Read: turn every kind on" }));
    await waitFor(() => expect(mtok.setRights).toHaveBeenCalledWith("writer", ["propose", "read"]));
    expect(await screen.findByText(/^Saved\. writer can read any kind from now on\./)).toBeTruthy();
  });

  it("keeps the last right on, and says what is still true when a save fails", async () => {
    mtok.list.mockResolvedValue([agent("writer", { rights: ["read:tasks"] })]);
    mtok.setRights.mockRejectedValue(new Error("the engine answered 500"));
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Read commitments" }));    // the last right
    expect(await screen.findByText(/Keep at least one right on/)).toBeTruthy();
    expect(mtok.setRights).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Read people" }));
    expect(await screen.findByText("Not saved: the engine answered 500. writer still cannot read people.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Read people" })).toHaveProperty("ariaPressed", "false");   // unchanged
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mtok.setRights).toHaveBeenCalledTimes(2));
  });

  it("says who proposed an agent from a card, and when you said yes; no token yet", async () => {
    mtok.list.mockResolvedValue([agent("researcher", { proposed_by: "writer", rights: ["read:tasks"], tokens: [] }), agent("writer")]);
    show("/agents/researcher");
    const head = (await screen.findByRole("heading", { level: 1, name: "researcher" })).parentElement!;
    expect(within(head).getByText(/^Proposed by writer · approved /)).toBeTruthy();
    expect(within(head).getByText(/no live token/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Replace the token" })).toBeNull();
    cleanup();
    show("/agents/writer");                                                  // plugged in by hand: no such line
    await screen.findByRole("heading", { level: 1, name: "writer" });
    expect(screen.queryByText(/^Proposed by/)).toBeNull();
  });

  it("makes the first token of an agent from a card at once, and shows it one time", async () => {
    mtok.list.mockResolvedValueOnce([agent("researcher", { proposed_by: "owner", tokens: [] })])
      .mockResolvedValue([agent("researcher", { proposed_by: "owner", tokens: [{ id: "new22222", revoked: false, last_used_at: null }] })]);
    mtok.add.mockResolvedValue({ name: "researcher", id: "new22222", token: TOKEN });
    show("/agents/researcher");
    expect(await screen.findByText(/^Proposed by you · approved /)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Make its token" }));   // nothing to stop: no confirm
    await waitFor(() => expect(mtok.add).toHaveBeenCalledWith({ name: "researcher" }));
    const peek = within(await screen.findByRole("dialog", { name: "New token for researcher" }));
    expect(peek.getByText(/Put it where researcher runs\.$/)).toBeTruthy();
    expect(mtok.revoke).not.toHaveBeenCalled();
    fireEvent.click(peek.getByRole("button", { name: "Done" }));
    expect(await screen.findByText(/^Made the token of researcher\./)).toBeTruthy();
  });

  it("says so for a name with no token", async () => {
    mtok.list.mockResolvedValue([]);
    show("/agents/ghost");
    expect(await screen.findByText(/No agent with a token has this name/)).toBeTruthy();
  });

  it("revokes only after the confirm in place, where Keep has the focus, and shows it revoked", async () => {
    mtok.list.mockResolvedValueOnce([agent("writer")]).mockResolvedValue([agent("writer", { revoked: true, revoked_at: NOW })]);
    mtok.revoke.mockResolvedValue({ revoked: true });
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke…" }));
    expect(mtok.revoke).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("group", { name: "Revoke writer?" });
    expect(within(confirm).getByText(/it can no longer read or propose\. What it already added stays\./)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "Keep" })));
    fireEvent.click(within(confirm).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(mtok.revoke).toHaveBeenCalledWith("writer"));
    expect(await screen.findByText(/^Revoked at \d\d:\d\d\. writer has no access\. What it added stays\.$/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Read commitments" })).toBeNull();   // no rights now: what it had
    expect(screen.getByText(/^Had: reads all · proposes all · asks first\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "plug it in again" }).getAttribute("href")).toBe("/agents/new?name=writer");
    expect(screen.queryByRole("button", { name: "Replace the token" })).toBeNull();
  });

  it("replaces a lost token after the confirm: one new token, the old one stops, the new one shows once", async () => {
    const tokensOf = [{ id: "old11111", revoked: false, last_used_at: NOW - 60_000 }, { id: "old00000", revoked: true, last_used_at: null }];
    mtok.list.mockResolvedValueOnce([agent("notes", { platform: "Paperclip", tokens: tokensOf })])
      .mockResolvedValue([agent("notes", { platform: "Paperclip", tokens: [...tokensOf, { id: "new22222", revoked: false, last_used_at: null }] })]);
    mtok.add.mockResolvedValue({ name: "notes", id: "new22222", token: TOKEN });
    mtok.revoke.mockResolvedValue({ revoked: true });
    show("/agents/notes");
    fireEvent.click(await screen.findByRole("button", { name: "Replace the token" }));
    const confirm = await screen.findByRole("group", { name: "Replace the token of notes?" });
    expect(within(confirm).getByText(/^The old token stops at once\./)).toBeTruthy();
    expect(mtok.add).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(mtok.revoke).toHaveBeenCalledWith("notes", "old11111"));
    expect(mtok.add).toHaveBeenCalledWith({ name: "notes" });                // no rights and no `new`: its own rights
    expect(mtok.revoke).toHaveBeenCalledTimes(1);                            // never the new token, never the agent
    const peek = within(await screen.findByRole("dialog", { name: "New token for notes" }));
    const code = peek.getByLabelText("The new token");
    expect(code.textContent).toBe("•".repeat(43));                           // masked, as in Plug in
    fireEvent.click(peek.getByRole("button", { name: "Show" }));
    expect(code.textContent).toBe(TOKEN);
    const setup = peek.getByText(/Then move the token to Paperclip's secret store/).closest(".snip")!;   // its platform's setup
    expect(setup.querySelector("pre")!.textContent).toContain(`"Authorization": "Bearer ${TOKEN}"`);
    fireEvent.click(peek.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(TOKEN)).toBeNull();                            // shown once
    expect(await screen.findByText(/^Replaced the token of notes\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Read commitments" })).toHaveProperty("disabled", false);   // still live
  });

  it("pauses at once and says what it means; Undo resumes it", async () => {
    mtok.list.mockResolvedValueOnce([agent("writer")]).mockResolvedValueOnce([agent("writer", { paused: true, paused_at: NOW })])
      .mockResolvedValue([agent("writer")]);
    mtok.setPaused.mockImplementation(async (name, paused) => ({ name, paused }));
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await waitFor(() => expect(mtok.setPaused).toHaveBeenCalledWith("writer", true));
    expect(await screen.findByText(/^Paused\. writer cannot read or propose until you resume it\./)).toBeTruthy();
    expect(await screen.findByText(/· paused by you at \d\d:\d\d$/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(mtok.revoke).not.toHaveBeenCalled();                              // its tokens stay
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mtok.setPaused).toHaveBeenLastCalledWith("writer", false));
    expect(await screen.findByText("Undone.")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("resumes a paused agent, and says what is still true when a save fails", async () => {
    mtok.list.mockResolvedValue([agent("writer", { paused: true, paused_at: NOW - 86_400_000 })]);
    mtok.setPaused.mockRejectedValueOnce(new Error("the engine answered 500")).mockImplementation(async (name, paused) => ({ name, paused }));
    show("/agents/writer");
    expect(await screen.findByText(/· paused by you on /)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(await screen.findByText("Not resumed: the engine answered 500. writer is still paused.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/^Resumed\. writer can read and propose again\./)).toBeTruthy();
    expect(mtok.setPaused).toHaveBeenLastCalledWith("writer", false);
  });

  it("says an agent asks first: every change it proposes is a card, and Auto is not built for it", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    show("/agents/writer");
    expect(await screen.findByText("Claude Code · active · asks first")).toBeTruthy();
    const trust = within(screen.getByRole("radiogroup", { name: "Trust for writer" }));
    const ask = trust.getByRole("radio", { name: /^Asks first/ });
    const auto = trust.getByRole("radio", { name: /^Auto/ });
    expect(ask.getAttribute("aria-checked")).toBe("true");
    expect(auto.getAttribute("aria-checked")).toBe("false");
    expect(auto).toHaveProperty("disabled", true);                          // the page never loosens it
    expect(auto.textContent).toMatch(/Not built yet for an agent/);
    expect(screen.getByText(/Trust, below, says which ones wait for you on Home\./)).toBeTruthy();
    fireEvent.click(ask);
    expect(mtok.setRights).not.toHaveBeenCalled();
  });

  it("takes as-owner away with Asks first, says so, and Undo gives it back", async () => {
    mtok.list.mockResolvedValue([agent("phone", { rights: ["read", "propose", "as-owner"] })]);
    mtok.setRights.mockImplementation(async (name, rights) => ({ name, rights }));
    show("/agents/phone");
    expect(await screen.findByText("Claude Code · active · auto")).toBeTruthy();
    const trust = within(screen.getByRole("radiogroup", { name: "Trust for phone" }));
    expect(trust.getByRole("radio", { name: /^Auto/ }).textContent).toMatch(/It writes as you/);
    fireEvent.click(trust.getByRole("radio", { name: /^Asks first/ }));
    await waitFor(() => expect(mtok.setRights).toHaveBeenCalledWith("phone", ["read", "propose"]));
    expect(await screen.findByText(/^Saved\. phone asks you first for every change\./)).toBeTruthy();
    expect(trust.getByRole("radio", { name: /^Asks first/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mtok.setRights).toHaveBeenLastCalledWith("phone", ["read", "propose", "as-owner"]));
    expect(await screen.findByText("Undone.")).toBeTruthy();
    expect(trust.getByRole("radio", { name: /^Auto/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the agent when a revoke fails, and says so", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    mtok.revoke.mockRejectedValue(new Error("the engine answered 500"));
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke…" }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Revoke writer?" })).getByRole("button", { name: "Revoke" }));
    expect(await screen.findByText("Not revoked: the engine answered 500. writer still has its access.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Read commitments" })).toHaveProperty("disabled", false);
  });

  it("keeps the agent with Keep or Esc, and gives the focus back to Revoke…", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke…" }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Revoke writer?" })).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Revoke…" })));
    fireEvent.click(screen.getByRole("button", { name: "Revoke…" }));
    fireEvent.keyDown(await screen.findByRole("button", { name: "Keep" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Revoke writer?" })).toBeNull());
    expect(mtok.revoke).not.toHaveBeenCalled();
  });
});

describe("An agent's commitments", () => {
  it("lists what you gave it, each with its deadline and its last report", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    const due = isoLocal(NOW + 3 * 86_400_000).slice(0, 10);
    mapi.tasks.mockResolvedValue({ open_questions: 0, tasks: [
      task("t1", "Draft the launch post", { deadline: due, lane: "this week",
        last_report: { what: "First draft is in the doc", when: isoLocal(NOW - 3_600_000) } }),
      task("t2", "Reply to the thread"),
    ] });
    show("/agents/writer");
    const sec = (await screen.findByRole("heading", { name: "Commitments" })).closest("section")!;
    const one = (await within(sec).findByRole("link", { name: "Draft the launch post" })).closest("li")!;
    expect(mapi.tasks).toHaveBeenCalledWith("", "principal:writer");               // that agent exactly, never a person
    expect(within(sec).getByRole("link", { name: "Draft the launch post" }).getAttribute("href")).toBe("/ledger/commitments/t1");
    expect(within(one).getByText(/^First draft is in the doc · Today, \d\d:\d\d$/)).toBeTruthy();
    expect(within(one).getByText(`by ${dayLabel(parseLocal(due), NOW)}`)).toBeTruthy();   // a date alone: no time
    const two = within(sec).getByRole("link", { name: "Reply to the thread" }).closest("li")!;
    expect(within(two).getByText("No report yet")).toBeTruthy();
    expect(within(sec).getByText("2 open")).toBeTruthy();
  });

  it("says when it has none, and that the agent sees new ones at its next call", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    show("/agents/writer");
    expect(await screen.findByText("No open commitments. An agent sees the ones you give it at its next call.")).toBeTruthy();
  });

  it("gives it one with a deadline, as your own write, then reads the list again", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    mapi.addTask.mockResolvedValue({ outcome: "task", text: "added to your tasks", cards: [] });
    show("/agents/writer");
    const form = await screen.findByRole("form", { name: "Give writer a commitment" });
    const reads = () => mapi.tasks.mock.calls.filter((c) => c[1] === "principal:writer").length;   // its own list
    await waitFor(() => expect(reads()).toBe(1));
    fireEvent.click(within(form).getByRole("button", { name: "Assign" }));
    expect(await within(form).findByText("Write what it should do.")).toBeTruthy();
    expect(mapi.addTask).not.toHaveBeenCalled();
    const due = isoLocal(NOW + 86_400_000).slice(0, 10);
    fireEvent.change(within(form).getByLabelText("Give writer a commitment"), { target: { value: "  Draft the launch post " } });
    fireEvent.change(within(form).getByLabelText("Deadline, if any"), { target: { value: due } });
    fireEvent.click(within(form).getByRole("button", { name: "Assign" }));
    await waitFor(() => expect(mapi.addTask).toHaveBeenCalledWith("Draft the launch post", due, "principal:writer"));
    expect(await within(form).findByText("Given to writer. It sees it at its next call.")).toBeTruthy();
    expect((within(form).getByLabelText("Give writer a commitment") as HTMLInputElement).value).toBe("");
    await waitFor(() => expect(reads()).toBe(2));                                   // the list, read again
  });

  it("passes on one of your own open commitments, picked by its text, with its own deadline", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    mapi.tasks.mockImplementation(async (...a: (string | undefined)[]) => ({ open_questions: 0, tasks: a[1] ? [] : [
      task("m1", "Book the venue", { owner: null, owner_type: null }), task("w1", "Reply to the thread"),
    ] }));
    const assign = vi.spyOn(ledger, "assign").mockResolvedValue({ outcome: "assigned", text: "", cards: [] });
    show("/agents/writer");
    const form = await screen.findByRole("form", { name: "Give writer a commitment" });
    const field = within(form).getByLabelText("Give writer a commitment") as HTMLInputElement;
    await waitFor(() => expect([...field.list!.options].map((o) => o.value)).toEqual(["Book the venue"]));   // yours only
    fireEvent.change(field, { target: { value: "Book the venue" } });
    expect((within(form).getByLabelText("Deadline, if any") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(form).getByRole("button", { name: "Assign" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("m1", "principal:writer"));
    expect(mapi.addTask).not.toHaveBeenCalled();
    expect(await within(form).findByText("Given to writer. It sees it at its next call.")).toBeTruthy();
    assign.mockRestore();
  });

  it("shows the engine's own reason when it did not take it, and keeps the text", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    mapi.addTask.mockResolvedValueOnce({ outcome: "secret_blocked", text: "blocked: this holds a secret (api_key)" })
      .mockRejectedValueOnce(new Error("add_task: the engine answered 500"));
    show("/agents/writer");
    const form = await screen.findByRole("form", { name: "Give writer a commitment" });
    fireEvent.change(within(form).getByLabelText("Give writer a commitment"), { target: { value: "Rotate the key" } });
    fireEvent.click(within(form).getByRole("button", { name: "Assign" }));
    expect(await within(form).findByText("Not given: blocked: this holds a secret (api_key).")).toBeTruthy();
    expect((within(form).getByLabelText("Give writer a commitment") as HTMLInputElement).value).toBe("Rotate the key");
    fireEvent.click(within(form).getByRole("button", { name: "Assign" }));
    expect(await within(form).findByText("Not given: add_task: the engine answered 500.")).toBeTruthy();
  });

  it("has no form for a revoked agent: it cannot call", async () => {
    mtok.list.mockResolvedValue([agent("writer", { revoked: true, revoked_at: NOW })]);
    show("/agents/writer");
    expect(await screen.findByRole("heading", { name: "Commitments" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Give writer a commitment" })).toBeNull();
  });
});

describe("Plug in an agent", () => {
  it("makes the token once, shows it once, and keeps Copy off before it exists", async () => {
    mtok.add.mockResolvedValue({ name: "writer", id: "ab12cd34", token: TOKEN });
    mtok.list.mockResolvedValue([agent("writer", { tokens: [{ id: "ab12cd34", revoked: false, last_used_at: null }] })]);
    const { unmount } = show("/agents/new");
    const copies = () => screen.getAllByRole("button", { name: "Copy", hidden: true });
    expect(copies().every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    const make = screen.getByRole("button", { name: "Make the token" }) as HTMLButtonElement;
    fireEvent.click(make);                                                    // no name yet: it says so, and makes nothing
    expect(screen.getByRole("alert").textContent).toBe("Give it a name first. Ken shows it on every change it makes.");
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
    expect(mtok.add).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Writer Bot" } });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("writer-bot");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "writer" } });
    fireEvent.click(screen.getByRole("button", { name: "Paperclip" }));
    fireEvent.click(screen.getByRole("button", { name: "Write-only" }));
    expect(make.disabled).toBe(false);
    fireEvent.click(make);
    await waitFor(() => expect(mtok.add).toHaveBeenCalledWith({ name: "writer", rights: ["propose"], platform: "Paperclip", new: true }));
    const code = await screen.findByLabelText("The new token");
    expect(code.closest(".off")).toBeNull();                                  // the shown variant
    await waitFor(() => expect(code.textContent).toBe("•".repeat(43)));      // masked, its own length
    const setup = screen.getByText(/Then move the token to Paperclip's secret store/).closest(".snip")!;
    expect(setup.querySelector("pre")!.textContent).not.toContain(TOKEN);
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(code.textContent).toBe(TOKEN);
    expect(setup.querySelector("pre")!.textContent).toContain(`"Authorization": "Bearer ${TOKEN}"`);
    expect((within(setup as HTMLElement).getByRole("button", { name: "Copy" }) as HTMLButtonElement).disabled).toBe(false);
    expect(await screen.findByText("Waiting for the first call…")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true);   // the token is made: locked
    unmount();
    show("/agents/new");                                                      // back again: the token is gone
    expect(screen.queryByText(TOKEN)).toBeNull();
    expect(screen.getByLabelText("The new token").textContent).not.toContain(TOKEN);
    expect((screen.getAllByRole("button", { name: "Show", hidden: true })[0] as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows Connected after the first call, then stops asking", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mtok.add.mockResolvedValue({ name: "writer", id: "ab12cd34", token: TOKEN });
      const fresh = [agent("writer", { tokens: [{ id: "ab12cd34", revoked: false, last_used_at: null }] })];
      mtok.list.mockResolvedValueOnce(fresh).mockResolvedValueOnce(fresh).mockResolvedValue([agent("writer", { tokens: [{ id: "ab12cd34", revoked: false, last_used_at: NOW }] })]);
      show("/agents/new");
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "writer" } });
      fireEvent.click(screen.getByRole("button", { name: "Make the token" }));
      expect(await screen.findByText("Waiting for the first call…")).toBeTruthy();
      await vi.advanceTimersByTimeAsync(3_100);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await screen.findByText(/^Connected · /)).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open writer" }).getAttribute("href")).toBe("/agents/writer");
      const calls = mtok.list.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mtok.list.mock.calls.length).toBe(calls);                       // no more polling
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a bot that reads the web Write-only, and warns when you give it Read", async () => {
    show("/agents/new");
    const warned = () => { const w = screen.queryByText(/^Grok reads the web\./); return !!w && !w.closest(".off"); };
    for (const grok of ["Grok Bot", "Grok Build"]) {
      fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
      fireEvent.click(screen.getByRole("button", { name: grok }));
      expect(screen.getByRole("button", { name: "Write-only" })).toHaveProperty("ariaPressed", "true");
      expect(warned()).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Read + propose" }));    // the owner decides
      expect(screen.getByRole("button", { name: "Read + propose" })).toHaveProperty("ariaPressed", "true");
      expect(warned()).toBe(true);
    }
    expect(document.querySelector(".snip pre")!.textContent).toContain("grok mcp add --transport http ken");
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(warned()).toBe(false);                                              // only for Grok
  });

  it("warns on a Grok agent's page while it may read", async () => {
    mtok.list.mockResolvedValue([agent("grok", { platform: "Grok Bot", rights: ["read:people", "propose"] })]);
    show("/agents/grok");
    expect(await screen.findByText(/^Grok reads the web\./)).toBeTruthy();
    expect(screen.getByText(/^Grok reads the web\./).classList.contains("off")).toBe(false);
  });

  it("shows the setup of the platform you pick", () => {
    show("/agents/new");
    const shown = () => document.querySelectorAll(".snip pre");
    expect(shown()).toHaveLength(1);
    expect(shown()[0]!.textContent).toContain("claude mcp add");
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(shown()).toHaveLength(1);
    expect(shown()[0]!.textContent).toContain("[mcp_servers.ken]");
    expect(screen.getByText("Codex setup")).toBeTruthy();
  });

  it("puts the host's MCP address in the setup, else this page's origin + /mcp", () => {
    const setup = () => document.querySelector(".snip pre")!.textContent;
    show("/agents/new");
    expect(setup()).toContain(`  ${location.origin}/mcp \\\n`);
    cleanup();
    const meta = Object.assign(document.createElement("meta"), { name: "ken-mcp-url", content: "https://api.kenninglabs.com/u/u-abc123/mcp" });
    document.head.append(meta);
    try {
      show("/agents/new");
      expect(setup()).toContain("  https://api.kenninglabs.com/u/u-abc123/mcp \\\n");
      expect(setup()).not.toContain(location.origin);
    } finally {
      meta.remove();
    }
  });

  it("takes the name of a revoked agent as a new name, and the agent is live again", async () => {
    const old = { id: "old11111", revoked: true, last_used_at: null };
    const gone = [agent("notes", { revoked: true, revoked_at: NOW - 60_000, tokens: [old] })];
    mtok.list.mockResolvedValueOnce(gone).mockResolvedValueOnce(gone)      // Agents, then Plug in reads it again
      .mockResolvedValue([agent("notes", { tokens: [old, { id: "ab12cd34", revoked: false, last_used_at: null }] })]);
    mtok.add.mockResolvedValue({ name: "notes", id: "ab12cd34", token: TOKEN });
    show("/agents");
    expect(within((await screen.findByRole("link", { name: "notes" })).closest("tr")!).getByText("Claude Code · revoked")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: /Plug in an agent/ }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "notes" } });
    const make = screen.getByRole("button", { name: "Make the token" }) as HTMLButtonElement;
    expect(make.disabled).toBe(false);                                        // no check here refuses the name
    fireEvent.click(make);
    await waitFor(() => expect(mtok.add).toHaveBeenCalledWith({ name: "notes", rights: ["read", "propose"], platform: "Claude Code", new: true }));
    expect(await screen.findByText("Waiting for the first call…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Agents" }));
    const row = (await screen.findByRole("link", { name: "notes" })).closest("tr")!;
    expect(within(row).getByText("Claude Code · not used yet")).toBeTruthy();   // live again
    expect(within(row).getByText("Reads all · proposes all · asks first")).toBeTruthy();
  });

  it("takes the name from the address: Plug it in again, from a revoked agent's page", () => {
    show("/agents/new?name=notes");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("notes");
  });

  it("checks the name before it makes a token: a live agent has it", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    show("/agents/new");
    await waitFor(() => expect(mtok.list).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "writer" } });
    fireEvent.click(screen.getByRole("button", { name: "Make the token" }));
    expect((await screen.findByRole("alert")).textContent).toBe("writer is already plugged in. Pick another name.");
    expect(mtok.add).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "writer-2" } });   // the line goes as you fix it
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("on a host, Claude and ChatGPT sign in at the shared address: no name, no rights, no token", () => {
    const shown = () => document.querySelector(".snip")!;
    show("/agents/new");
    expect(screen.queryByRole("button", { name: "Claude" })).toBeNull();    // a self-hosted engine has no sign-in
    cleanup();
    const meta = Object.assign(document.createElement("meta"), { name: "ken-mcp-url", content: "https://api.kenninglabs.com/u/u-abc123/mcp" });
    document.head.append(meta);
    try {
      show("/agents/new");
      fireEvent.click(screen.getByRole("button", { name: "ChatGPT" }));
      expect(shown().querySelector("pre")!.textContent).toBe("https://api.kenninglabs.com/mcp");
      expect(within(shown() as HTMLElement).getByText(/^In ChatGPT: Settings, Apps, Create\./)).toBeTruthy();
      expect((within(shown() as HTMLElement).getByRole("button", { name: "Copy" }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true);
      expect(screen.queryByRole("button", { name: "Make the token" })).toBeNull();          // hidden: no token
      expect(screen.getByText("No token: ChatGPT signs in with your Ken account.")).toBeTruthy();
      expect(screen.getByText("Ken does not see this sign-in here")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));                // back to a token
      expect(shown().querySelector("pre")!.textContent).toContain("https://api.kenninglabs.com/u/u-abc123/mcp");
    } finally {
      meta.remove();
    }
  });

  it("shows the rights kind by kind in place, and says Kind by kind when no preset fits", () => {
    show("/agents/new");
    fireEvent.click(screen.getByRole("button", { name: "Kind by kind" }));
    fireEvent.click(screen.getByRole("button", { name: "Propose people" }));
    expect(screen.getByText(/^Kind by kind: reads all · proposes 7 kinds\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Read + propose" })).toHaveProperty("ariaPressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "Hide the kinds" }));
    expect(screen.queryByRole("button", { name: "Propose people" })).toBeNull();
  });

  it("says why when the engine refuses the name", async () => {
    mtok.add.mockRejectedValue(new Error("'owner' is taken (the owner, or an agent token in config)"));
    show("/agents/new");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "owner" } });
    fireEvent.click(screen.getByRole("button", { name: "Make the token" }));
    expect((await screen.findByRole("alert")).textContent).toContain("is taken");
    expect(screen.getAllByRole("button", { name: "Copy", hidden: true }).every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});
