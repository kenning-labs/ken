// @vitest-environment jsdom
// Home with the engine's tools mocked: the card flow, your lane on the timeline, and the Done tick.
import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Card, type Commitment, type Principal, api, callTool, tokens } from "../api";
import { Home, undoWindow } from "../pages/Home";
import { Toasts } from "../parts";
import { Shell, onQueryError } from "../Shell";
import { isoLocal } from "../time";
import { type Item, axis, buildLanes, chips } from "./model";
import { stepOf } from "./NeedsYou";

vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: {
    pending: vi.fn(), tasks: vi.fn(), changes: vi.fn(), reads: vi.fn(), decide: vi.fn(), completeTask: vi.fn(),
    context: vi.fn(), whoIs: vi.fn(),
  },
  tokens: { list: vi.fn() },
  callTool: vi.fn(),
}));
const mock = vi.mocked(api);

const NOW = Date.now();
const card = (id: string, name: string): Card => ({
  card_id: id, question: `${name}, a designer`, kind: `people.${name}`, title: "New person", subject: name,
  at: isoLocal(NOW - 3_600_000), who: "writer",
  show: { question: `Add ${name}?`, yes: "Yes, add", no: "No", done: [`Added ${name}`, `Did not add ${name}`] },
});
const task = (id: string, text: string): Commitment => ({
  id, text, lane: "today", deadline: isoLocal(NOW).slice(0, 10), project: null, owner: null,
  slot: { start: isoLocal(NOW + 3_600_000), minutes: 30 },
});

function renderHome() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter><Routes><Route index element={<Home />} /><Route path="ask" element={<AskGot />} /></Routes><Toasts /></MemoryRouter>
    </QueryClientProvider>,
  );
}
// Ask, as far as Home sees it: the question it was handed
function AskGot() {
  return <p>Ask got: {String((useLocation().state as { ask?: string } | null)?.ask)}</p>;
}
const agent = (id: string): Principal => ({ id, rights: ["read"], revoked: false, platform: null, created_at: 0, revoked_at: null, tokens: [{ id: "t", revoked: false, last_used_at: null }] });

beforeEach(() => {
  vi.resetAllMocks();
  undoWindow.ms = 0;   // an answer goes at once; the Undo tests set their own window
  mock.changes.mockResolvedValue({ since: isoLocal(NOW), changes: [] });
  mock.tasks.mockResolvedValue({ tasks: [], open_questions: 0 });
  mock.pending.mockResolvedValue([]);
  mock.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [] });
  vi.mocked(tokens).list.mockResolvedValue([]);
  vi.mocked(callTool).mockResolvedValue({});   // world(): an empty ledger
});
const EMPTY = { answers: {}, ticks: {}, gone: {} };
afterEach(cleanup);

describe("in the shell", () => {
  it("still draws Home, with no toast, when the tokens list fails", async () => {
    mock.pending.mockResolvedValue([card("c1", "nina")]);
    vi.mocked(tokens).list.mockRejectedValue(new Error("the engine answered 403"));
    const onError = vi.fn(onQueryError);
    const qc = new QueryClient({ queryCache: new QueryCache({ onError }), defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter><Routes><Route element={<Shell />}><Route index element={<Home />} /></Route></Routes><Toasts /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Add nina?")).toBeTruthy();
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ queryKey: ["tokens"] })));
    expect(document.querySelector(".toast")).toBeNull();
  });
});

describe("Needs you", () => {
  it("gives a card the first of five heights that holds it, and clips past the last", () => {
    expect(stepOf(0)).toEqual({ h: 208, clip: false });
    expect(stepOf(208)).toEqual({ h: 208, clip: false });
    expect(stepOf(209)).toEqual({ h: 256, clip: false });
    expect(stepOf(400)).toEqual({ h: 400, clip: false });
    expect(stepOf(401)).toEqual({ h: 400, clip: true });
    expect(stepOf(582, 1.6)).toEqual({ h: 640, clip: false }); // the phone scale
  });

  it("answers the front card and shows the next one in the same slot", async () => {
    mock.pending.mockResolvedValueOnce([card("c1", "nina"), card("c2", "omar")]).mockResolvedValue([card("c2", "omar")]);
    mock.decide.mockResolvedValue({ outcome: "applied" });
    renderHome();
    const slot = (await screen.findByText("Add nina?")).closest(".nslot") as HTMLElement;
    expect(slot).not.toBeNull();
    fireEvent.click(within(slot).getByRole("button", { name: "Yes, add" }));
    await waitFor(() => expect(mock.decide).toHaveBeenCalledWith("c1", true, false));
    // the next card shows in the same cell; the answered one stays in it, hidden
    expect((await within(slot).findByText("Add omar?")).closest(".nslot")).toBe(slot);
    expect(slot.querySelector('[data-card="c1"]')!.className).toContain("off");
    expect(slot.querySelector('[data-card="c2"]')!.className).not.toContain("off");
    expect(await screen.findByRole("button", { name: /You answered · 1/ })).toBeTruthy();
  });

  it("answers one card for a double click", async () => {
    mock.pending.mockResolvedValueOnce([card("c1", "nina"), card("c2", "omar")]).mockResolvedValue([card("c2", "omar")]);
    mock.decide.mockResolvedValue({ outcome: "applied" });
    renderHome();
    const yes = () => screen.getAllByRole("button", { name: "Yes, add" }).find((b) => !b.closest(".off"))!;
    await screen.findByText("Add nina?");
    fireEvent.click(yes(), { detail: 1 });
    await screen.findByRole("button", { name: /You answered · 1/ });
    fireEvent.click(yes(), { detail: 2 });   // the second click of the double click lands on the next card
    fireEvent.click(yes(), { detail: 1 });   // and so does one within 400 ms of it
    await waitFor(() => expect(mock.decide).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(mock.decide).toHaveBeenCalledTimes(1);
  });

  it("answers one card for a held Y key", async () => {
    mock.pending.mockResolvedValueOnce([card("c1", "nina"), card("c2", "omar")]).mockResolvedValue([card("c2", "omar")]);
    mock.decide.mockResolvedValue({ outcome: "applied" });
    renderHome();
    const front = async () => (await screen.findAllByRole("button", { name: "Yes, add" })).find((b) => !b.closest(".off"))!.closest(".nc")!;
    fireEvent.keyDown(await front(), { key: "y", repeat: true });   // a repeat alone answers nothing
    expect(mock.decide).not.toHaveBeenCalled();
    fireEvent.keyDown(await front(), { key: "y" });
    await screen.findByRole("button", { name: /You answered · 1/ });
    for (let i = 0; i < 5; i++) fireEvent.keyDown(await front(), { key: "y", repeat: true });
    await waitFor(() => expect(mock.decide).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(mock.decide).toHaveBeenCalledTimes(1);
  });

  it("does not count an answer another client gave first", async () => {
    mock.pending.mockResolvedValueOnce([card("c1", "nina")]).mockResolvedValue([]);
    mock.decide.mockResolvedValue({ outcome: "no_such_card" });
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "Yes, add" }));
    expect(await screen.findByText(/already answered in another place/)).toBeTruthy();
    expect(screen.queryByText(/You said yes/)).toBeNull();
    expect(screen.queryByText(/You answered/)).toBeNull();
  });

  it("is all clear with Ken, one line, and next steps from your own data", async () => {
    mock.tasks.mockResolvedValue({ tasks: [{ ...task("t1", "Send the brief"), lane: "overdue" }], open_questions: 0 });
    vi.mocked(callTool).mockResolvedValue({ people: [{ name: "Nadia Brandt" }], projects: [] });
    renderHome();
    const clear = (await screen.findByText("Nothing needs you")).closest(".rcpt")!;
    expect(clear.querySelector(".kch")).not.toBeNull();
    // 2 questions and Plug in an agent: no agent has a live token
    await waitFor(() => expect(within(clear as HTMLElement).getAllByRole("link").map((a) => a.textContent))
      .toEqual(["What's overdue?", "Who is Nadia Brandt?", "Plug in an agent"]));
    expect(within(clear as HTMLElement).getByRole("link", { name: "Plug in an agent" }).getAttribute("href")).toBe("/agents/new");
    // a question opens Ask with it
    fireEvent.click(within(clear as HTMLElement).getByRole("link", { name: "What's overdue?" }));
    expect(await screen.findByText("Ask got: What's overdue?")).toBeTruthy();
  });

  it("asks you 3 questions and no Plug in once 2 agents are live", async () => {
    vi.mocked(tokens).list.mockResolvedValue([agent("writer"), agent("builder")]);
    renderHome();
    const clear = (await screen.findByText("Nothing needs you")).closest(".rcpt") as HTMLElement;
    await waitFor(() => expect(within(clear).getAllByRole("link").map((a) => a.textContent))
      .toEqual(["What can you help me with?", "What is due this week?", "What changed today?"]));
  });

  it("is all clear after your last answer, with what you said and the next steps", async () => {
    mock.pending.mockResolvedValueOnce([card("c1", "nina")]).mockResolvedValue([]);
    mock.decide.mockResolvedValue({ outcome: "applied" });
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "Yes, add" }));
    const clear = (await screen.findByText(/^All clear · \d\d:\d\d$/)).closest(".rcpt") as HTMLElement;
    expect(within(clear).getByText("You said yes to 1.")).toBeTruthy();
    expect(await within(clear).findByRole("link", { name: "What can you help me with?" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /You answered · 1/ })).toBeTruthy();   // the list is in the peek
  });

  it("holds an answer for the undo window, and Undo takes it back", async () => {
    undoWindow.ms = 60_000;
    mock.pending.mockResolvedValue([card("c1", "nina"), card("c2", "omar")]);
    renderHome();
    const slot = (await screen.findByText("Add nina?")).closest(".nslot") as HTMLElement;
    fireEvent.click(within(slot).getByRole("button", { name: "Yes, add" }));
    expect(await screen.findByText("Yes, add", { selector: ".last b" })).toBeTruthy();   // Noted: Yes, add
    expect(slot.querySelector('[data-card="c1"]')!.className).toContain("off");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(slot.querySelector('[data-card="c1"]')!.className).not.toContain("off"));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(mock.decide).not.toHaveBeenCalled();
  });

  it("sends a held answer at once when the page closes", async () => {
    undoWindow.ms = 60_000;
    mock.pending.mockResolvedValue([card("c1", "nina")]);
    mock.decide.mockResolvedValue({ outcome: "applied" });
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "No" }));
    expect(mock.decide).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    expect(mock.decide).toHaveBeenCalledWith("c1", false, true);   // keepalive: the call outlives the page
  });

  it("puts the card back when the answer fails", async () => {
    mock.pending.mockResolvedValue([card("c1", "nina")]);
    mock.decide.mockRejectedValue(new Error("decide: the engine answered 500"));
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "No" }));
    expect(await screen.findByText("Add nina?")).toBeTruthy();
  });
});

describe("a card about a kind", () => {
  const POST = {
    url: { type: "url", required: true }, ref_tag: { type: "text", required: true },
    format: { type: "enum", values: ["thread", "single"] }, idea: { type: "ref", to: "ideas" },
  };
  const kindCard: Card = {
    card_id: "k1", kind: "kinds.x_posts", title: "Save kind", subject: "X posts", at: isoLocal(NOW - 60_000), who: "writer",
    question: 'Kind "x_post" (X posts): A post published on X. Fields: url (url, required); ...', current: null,
    json: { proposed: { one: "x_post", description: "A post published on X.", fields: POST }, current: null },
    show: { question: "Save this about X posts?", yes: "Yes, save it", no: "No, skip it", done: ["Saved it", "Skipped it"] },
  };

  it("shows what the kind is and its fields, not its JSON", async () => {
    mock.pending.mockResolvedValue([kindCard]);
    renderHome();
    const fields = await screen.findByRole("list", { name: "Fields" });
    expect(within(fields).getAllByRole("listitem").map((li) => li.textContent)).toEqual(
      ["urlurl · required", "ref_tagtext · required", "formatone of thread, single", "idearef to ideas"]);
    expect(screen.getByText("A post published on X.")).toBeTruthy();
    expect(document.querySelector(".nslot")!.textContent).not.toMatch(/[{}]/);
  });

  it("shows a record of a defined kind as its fields, now and proposed", async () => {
    vi.mocked(callTool).mockImplementation(async (name: string) => (name === "world"
      ? { kinds: [{ kind: "x_posts", one: "x_post", description: "A post", fields: POST, rows: [] },
          { kind: "ideas", one: "idea", description: "An idea", fields: { title: { type: "text" } }, rows: [] }] }
      : {}) as never);
    mock.pending.mockResolvedValue([{
      ...kindCard, kind: "x_posts.x_1205", title: "Update x_post", subject: "X 1205",
      question: "url: https://x.com/a/1; format: single; idea: Agents forget", current: "url: https://x.com/a/1; format: thread",
      json: { proposed: { format: "single", idea: "ideas.agents_forget", url: "https://x.com/a/1" },
        current: { format: "thread", url: "https://x.com/a/1" } },
    }]);
    renderHome();
    const both = await screen.findByRole("group", { name: "Now and proposed" });
    await waitFor(() => expect(within(both).getByRole("link", { name: "agents forget" })).toBeTruthy());   // a ref is a chip
    const [now, proposed] = [...both.querySelectorAll("dl.kfs")].map((dl) =>
      [...dl.querySelectorAll("div")].map((d) => `${d.querySelector("dt")!.textContent}=${d.querySelector("dd")!.textContent}`));
    expect(now).toEqual(["Url=x.com/a/1", "Format=thread"]);
    expect(proposed).toEqual(["Url=x.com/a/1", "Format=single", "Idea=agents forget"]);
  });
});

describe("a card that adds an agent", () => {
  const agentCard: Card = {
    card_id: "a1", kind: "agent:researcher", type: "agent", title: "New agent", subject: "researcher", at: isoLocal(NOW - 60_000),
    who: "writer", question: "Add the agent researcher?", current: null, note: "Finds launch threads for the morning posts",
    agent: { name: "researcher", rights: ["read:tasks", "propose:tasks"], platform: "Claude Code", why: "Finds launch threads for the morning posts",
      commitments: ["Find three launch threads", "Draft one reply for each"], proposed_by: "writer" },
    show: { question: "Add the agent researcher?", yes: "Add it", no: "Don't add it", done: ["Added the agent researcher", "Did not add it"],
      effect: ["Ken adds researcher with these rights and no token; the agent that asked takes its token once", "Nothing is made; writer is told"] },
  };

  it("shows the platform, the rights in the Agents page's words, the first commitments and who proposed it", async () => {
    mock.pending.mockResolvedValue([agentCard]);
    renderHome();
    expect(await screen.findByText("Add the agent researcher?")).toBeTruthy();
    const dl = document.querySelector(".nc dl[aria-label='The agent']")!;
    const rows = [...dl.querySelectorAll("div")].map((d) => `${d.querySelector("dt")!.textContent}=${d.querySelector("dd")!.textContent}`);
    expect(rows).toEqual(["Platform=Claude Code", "Rights=Reads commitments · proposes commitments · asks first",
      "Commitments=Find three launch threadsDraft one reply for each"]);
    const by = document.querySelector(".nc .by")!.textContent;
    expect(by).toMatch(/^Proposed by writer · Finds launch threads for the morning posts/);
    expect(screen.getByRole("button", { name: "Add it" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Don't add it" })).toBeTruthy();
    expect(document.querySelector(".nslot")!.textContent).not.toMatch(/[{}[\]]|read:tasks/);   // words, never the raw rights
  });

  it("sends a plain yes: an agent card takes no edit", async () => {
    mock.pending.mockResolvedValue([agentCard]);
    mock.decide.mockResolvedValue({ outcome: "applied" });
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "Add it" }));
    await waitFor(() => expect(mock.decide).toHaveBeenCalledWith("a1", true, false));
  });
});

describe("Since you left", () => {
  it("always shows your lane, empty or not", async () => {
    const lanes = buildLanes({ changes: [], cards: [], tasks: [], session: EMPTY, since: NOW - 1e6, now: NOW });
    expect(lanes.map((l) => l.key)).toEqual(["you"]);
    const mine = buildLanes({
      changes: [
        { entry: "launch", kind: "projects", change: "updated", who: "owner", by: "owner", at: isoLocal(NOW - 6e5) },
        { entry: "nina", kind: "people", change: "created", who: "writer", by: "agent", at: isoLocal(NOW - 5e5) },
      ],
      cards: [], tasks: [], session: EMPTY, since: NOW - 1e6, now: NOW,
    });
    expect(mine.map((l) => l.key)).toEqual(["agent:writer", "you"]);
    expect(mine[1]!.items.map((i) => i.entry)).toEqual(["launch"]);
    renderHome();
    expect(await screen.findByText("Nothing changed since you left.")).toBeTruthy();   // the list form: no lanes
  });

  it("puts an answer on its card's item, not on a chip of its own", () => {
    const lanes = buildLanes({
      changes: [
        { entry: "nina", kind: "people", change: "answered", answer: "yes", who: "owner", by: "owner", at: isoLocal(NOW - 4e5), card_id: "k1" },
        { entry: "nina", kind: "people", change: "created", who: "writer", by: "agent", at: isoLocal(NOW - 4e5), card_id: "k1" },
      ],
      cards: [], tasks: [], session: EMPTY, since: NOW - 1e6, now: NOW,
    });
    expect(lanes.map((l) => [l.key, l.items.length])).toEqual([["agent:writer", 1], ["you", 0]]);
    expect(lanes[0]!.items[0]!.status).toMatch(/^You said yes · \d\d:\d\d$/);
  });

  it("packs a lane into two rows, then joins what would touch", () => {
    const ax = axis([NOW - 3e5], NOW - 1e6, NOW, 1000)!;
    const it = (k: string, m: number): Item => ({
      key: k, lane: "agent:w", m, zone: "axis", actor: { key: "agent:w", kind: "agent", name: "w" }, label: `entry ${k}`,
      entry: k, icon: "plus", st: "in", verb: "added", status: "",
    });
    const cs = chips([it("a", NOW - 3e5), it("b", NOW - 3e5), it("c", NOW - 3e5)], ax, 1000);
    expect(cs.map((c) => [c.row, c.items.map((i) => i.key).join("")])).toEqual([[0, "ac"], [1, "b"]]);
  });
});

describe("Due", () => {
  it("marks a commitment done and keeps its row", async () => {
    mock.tasks.mockResolvedValue({ tasks: [task("t1", "Send the draft")], open_questions: 0 });
    mock.completeTask.mockResolvedValue({ outcome: "completed" });
    renderHome();
    const box = await screen.findByRole("checkbox", { name: "Done: Send the draft" });
    expect(box.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(box);
    expect(mock.completeTask).toHaveBeenCalledWith("t1");
    await waitFor(() => expect(box.getAttribute("aria-checked")).toBe("true"));
    expect(box.isConnected).toBe(true);
    // your tick lands on the timeline, as yours
    expect(await screen.findByRole("button", { name: /^You marked done Send the draft/ })).toBeTruthy();
  });

  it("gives a commitment to a live agent from its owner's name, and the row shows the agent", async () => {
    mock.tasks.mockResolvedValue({ tasks: [task("t1", "Send the draft")], open_questions: 0 });
    vi.mocked(tokens).list.mockResolvedValue([agent("writer"), { ...agent("old"), revoked: true }]);
    vi.mocked(callTool).mockImplementation(async (name: string) => (name === "assign_task" ? { outcome: "assigned" } : {}));
    renderHome();
    const row = (await screen.findByRole("checkbox", { name: "Done: Send the draft" })).closest("li")!;
    fireEvent.keyDown(within(row).getByRole("button", { name: "Owner: You. Assign to…" }), { key: "Enter" });
    await waitFor(() => expect(screen.getAllByRole("menuitemradio").map((i) => i.textContent))
      .toEqual(["You", "writer"]));                                               // a revoked agent is not offered
    const items = screen.getAllByRole("menuitemradio");
    expect(items[0]!.getAttribute("aria-checked")).toBe("true");
    const reads = mock.tasks.mock.calls.length;
    fireEvent.click(items[1]!);
    await waitFor(() => expect(callTool).toHaveBeenCalledWith("assign_task",
      { task_id: "t1", owner: "principal:writer", source: "web UI", provenance: "user" }));
    expect(await within(row).findByRole("button", { name: "Owner: writer. Assign to…" })).toBeTruthy();
    expect(await screen.findByText("Given to writer: Send the draft")).toBeTruthy();
    expect(mock.tasks).toHaveBeenCalledTimes(reads);                              // the rows change in place: no new read
  });

  it("says why when Ken did not take the new owner, and the row keeps its owner", async () => {
    mock.tasks.mockResolvedValue({ tasks: [task("t1", "Send the draft")], open_questions: 0 });
    vi.mocked(tokens).list.mockResolvedValue([agent("writer")]);
    vi.mocked(callTool).mockImplementation(async (name: string) =>
      (name === "assign_task" ? { outcome: "not_found", text: "no open task matches t1" } : {}));
    renderHome();
    const row = (await screen.findByRole("checkbox", { name: "Done: Send the draft" })).closest("li")!;
    fireEvent.keyDown(within(row).getByRole("button", { name: "Owner: You. Assign to…" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /writer/ }));
    expect(await screen.findByText("Could not assign it: no open task matches t1")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Owner: You. Assign to…" })).toBeTruthy();
  });
});
