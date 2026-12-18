// @vitest-environment jsdom
// The Ledger with the engine's tools mocked: each kind's main state and its empty state, the "Changed by"
// filter, an entry page, a commitment's light edits in the peek and what happens when Ken says no.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Principal, api, tokens } from "../api";
import { Ledger } from "../pages/Ledger";
import { Toasts } from "../parts";
import { DAY, isoLocal } from "../time";
import { type DefinedKind, type Reader, type Ruling, type Task, type World, deadlineLane, dueLabel, keyOf, laneOf, ledger, readersOf,
  splitWhy } from "./data";

vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), completeTask: vi.fn(), changes: vi.fn() },
  tokens: { list: vi.fn() },
}));
vi.mock("./data", async (real) => ({
  ...(await real<typeof import("./data")>()),
  ledger: { world: vi.fn(), tasks: vi.fn(), reads: vi.fn(), entry: vi.fn(), reschedule: vi.fn(), assign: vi.fn(), saveKind: vi.fn() },
}));
const mapi = vi.mocked(api);
const mock = vi.mocked(ledger);

const NOW = Date.now();
const day = (d: number) => isoLocal(NOW + d * DAY).slice(0, 10);
const row = { updated: isoLocal(NOW - DAY), who: "builder", by: "agent" as const };
const EMPTY: World = { projects: [], people: [], assets: [], preferences: [], decisions: [], counts: {} };
const ruling = (kind: string, name: string, note: string, affects: Ruling["affects"], extra: Partial<Ruling> = {}): Ruling =>
  ({ id: `${kind}.${name.replace(/ /g, "_")}`, name, note, affects, ...row, ...extra });
const WORLD: World = {
  ...EMPTY,
  projects: [{ id: "projects.launch", name: "launch", note: "The spring launch.", ...row, people: [{ name: "nora quist", rel: "member", text: "nora quist is a member of launch" }], projects: [], assets: [] }],
  people: [{ id: "people.nora_quist", name: "nora quist", note: "Designer.", ...row, by: "owner", who: "owner", people: [], projects: [{ name: "launch", rel: "member", text: "nora quist is a member of launch" }], assets: [] }],
  decisions: [ruling("decisions", "no video", "Static images only. Why: one person posts by hand.", [{ name: "launch", kind: "project" }], { owner: "nora quist" })],
  preferences: [
    ruling("preferences", "post format", "A hook and up to 3 replies.", [{ name: "launch", kind: "project" }]),
    ruling("preferences", "voice", "Plain words.", [], { who: "owner", by: "owner" }),
  ],
};
const task = (id: string, text: string, extra: Partial<Task> = {}): Task =>
  ({ id, text, status: "open", lane: "today", deadline: day(0), project: "launch", owner: null, created: isoLocal(NOW - 2 * DAY),
    who: "owner", by: "owner", ...extra });
const TASKS: Task[] = [
  task("t1", "Draft the post"),
  task("t2", "Send the deck", { lane: "overdue", deadline: day(-2), owner: "writer", owner_type: "agent", who: "writer", by: "agent" }),
  task("t3", "Ship the page", { status: "done", lane: undefined, completed: isoLocal(NOW - DAY), deadline: day(-1) }),
];
const agent = (id: string, rights: string[], live = true): Principal => ({
  id, rights, revoked: false, platform: null, created_at: 0, revoked_at: null, tokens: [{ id: "ab12cd34", revoked: !live, last_used_at: null }],
});

function open(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="ledger/*" element={<Ledger />} /></Routes>
        <Toasts />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.world.mockResolvedValue(WORLD);
  mock.tasks.mockResolvedValue({ tasks: TASKS });
  mock.reads.mockResolvedValue({ since: day(-30), agents: [
    { who: "writer", reads: 3, named: { no_video: 3 } },
    { who: "builder", reads: 1 },
  ] });
  vi.mocked(tokens).list.mockResolvedValue([
    agent("writer", ["read:decisions", "read:preferences"]), agent("builder", ["read", "propose"]),
    agent("coder", ["read", "propose"], false), agent("grok", ["propose"]),
  ]);
  mapi.pending.mockResolvedValue([]);
  mapi.changes.mockResolvedValue({ since: day(-2), changes: [] });
});
afterEach(cleanup);

describe("commitments", () => {
  it("puts each commitment in its lane and marks one done in place", async () => {
    mapi.completeTask.mockResolvedValue({ outcome: "completed" });
    open("/ledger");
    const today = await screen.findByRole("region", { name: "Today" });
    expect(within(today).getByText("Draft the post")).toBeTruthy();
    expect(within(today).getByText("Draft the post").closest("li")!.querySelector(".m")!.textContent).toBe("You · today");   // a date alone: no time
    const late = screen.getByRole("region", { name: "Overdue" });
    expect(within(late).getByText("Send the deck").getAttribute("href")).toBe("/ledger/commitments/t2");
    expect(within(late).getByText("Send the deck").closest("li")!.querySelector(".m > span:last-child")!.textContent).toMatch(/^writer · overdue, /);
    expect(within(late).getByText(/^overdue, /).className).toBe("late");          // red only for overdue
    expect(screen.getByRole("link", { name: /All/ }).textContent).toContain("3");
    fireEvent.click(screen.getByRole("checkbox", { name: "Done: Draft the post" }));
    expect(mapi.completeTask).toHaveBeenCalledWith("t1");
    expect(screen.getByRole("checkbox", { name: "Done: Draft the post" }).getAttribute("aria-checked")).toBe("true");
    expect(await screen.findByText("Marked done: Draft the post")).toBeTruthy();
  });

  it("gives a commitment to an agent from its owner's name on the board; a closed one has no menu", async () => {
    mock.assign.mockResolvedValue({ outcome: "assigned" });
    open("/ledger");
    const row = (await screen.findByText("Draft the post")).closest("li")!;
    fireEvent.keyDown(within(row).getByRole("button", { name: "Owner: You. Assign to…" }), { key: "Enter" });
    await waitFor(() => expect(screen.getAllByRole("menuitemradio").map((i) => i.textContent))
      .toEqual(["You", "writer", "builder", "coder", "grok"]));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "builder" }));
    await waitFor(() => expect(mock.assign).toHaveBeenCalledWith("t1", "principal:builder"));
    expect(await within(row).findByRole("button", { name: "Owner: builder. Assign to…" })).toBeTruthy();
    const late = screen.getByText("Send the deck").closest("li")!;                  // an agent's: it is checked
    fireEvent.keyDown(within(late).getByRole("button", { name: "Owner: writer. Assign to…" }), { key: "Enter" });
    expect((await screen.findByRole("menuitemradio", { name: "writer" })).getAttribute("aria-checked")).toBe("true");
    expect(within(screen.getByText("Ship the page").closest("li")!).queryByRole("button", { name: /Assign to/ })).toBeNull();
  });

  it("never shows a closed commitment as overdue: it sits in the lane of the day it closed, and lanes count open ones", async () => {
    mock.tasks.mockResolvedValue({ tasks: [...TASKS,
      task("t4", "Fix the footer", { status: "done", lane: undefined, completed: isoLocal(NOW), deadline: day(-3) })] });
    open("/ledger/commitments");
    const late = await screen.findByRole("region", { name: "Overdue" });
    expect(within(late).queryByText("Ship the page")).toBeNull();
    expect(within(late).queryByText("Fix the footer")).toBeNull();
    expect(within(late).getByRole("heading").textContent).toBe("Overdue 1");
    const today = screen.getByRole("region", { name: "Today" });
    expect(within(today).getByText("Fix the footer")).toBeTruthy();                 // closed today
    expect(within(today).getByRole("heading").textContent).toBe("Today 1");          // open ones only
    const week = screen.getByRole("region", { name: "This week" });
    expect(within(week).getByText("Ship the page")).toBeTruthy();                   // closed yesterday
    expect(within(week).getByRole("heading").textContent).toBe("This week 0");
    expect(within(week).getByText(/· done /)).toBeTruthy();
  });

  it("shows 8 cards a lane, open first, and the rest in place on Show more", async () => {
    const later = Array.from({ length: 12 }, (_, i) => task(`l${i}`, `Later ${String(i).padStart(2, "0")}`, { lane: "someday", deadline: day(20 + i) }));
    const shut = task("d1", "Closed earlier", { status: "done", lane: undefined, completed: isoLocal(NOW - DAY), deadline: day(-9) });
    const week = Array.from({ length: 8 }, (_, i) => task(`w${i}`, `Week ${i}`, { lane: "this week", deadline: day(2) }));
    mock.tasks.mockResolvedValue({ tasks: [...later, ...week, shut] });
    open("/ledger/commitments");
    const lane = await screen.findByRole("region", { name: "Later" });
    expect(within(lane).getAllByRole("listitem")).toHaveLength(8);
    expect(within(lane).getByRole("heading").textContent).toBe("Later 12");
    const thisWeek = screen.getByRole("region", { name: "This week" });
    expect(within(thisWeek).queryByText("Closed earlier")).toBeNull();            // the cap hides the done one, not an open one
    expect(within(thisWeek).getByRole("button", { name: "Show 1 more" })).toBeTruthy();
    fireEvent.click(within(lane).getByRole("button", { name: "Show 4 more" }));
    expect(within(lane).getAllByRole("listitem")).toHaveLength(12);
    expect(within(lane).queryByRole("button", { name: /more/ })).toBeNull();
    expect(document.activeElement?.textContent).toBe("Later 08");                   // focus on the first card it showed
  });

  it("undoes the tick and says why when Ken does not mark it done", async () => {
    mapi.completeTask.mockResolvedValue({ outcome: "no_task", text: "that task is no longer open" });
    open("/ledger/commitments");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Done: Draft the post" }));
    expect(await screen.findByText("Could not mark it done: that task is no longer open")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Done: Draft the post" }).getAttribute("aria-checked")).toBe("false");
  });

  it("shows only the open ones in the Open scope", async () => {
    open("/ledger/commitments?scope=open");
    await screen.findByText("Draft the post");
    expect(screen.queryByText("Ship the page")).toBeNull();
  });

  it("filters the board by who changed each commitment last", async () => {
    open("/ledger/commitments");
    await screen.findByText("Draft the post");
    fireEvent.change(screen.getByRole("combobox", { name: "Changed by" }), { target: { value: "agent:writer" } });
    await waitFor(() => expect(screen.queryByText("Draft the post")).toBeNull());
    expect(screen.getByText("Send the deck")).toBeTruthy();
  });

  it("says what fills the board when there is none", async () => {
    mock.tasks.mockResolvedValue({ tasks: [] });
    open("/ledger/commitments");
    expect(await screen.findByText("No commitments yet.")).toBeTruthy();
  });
});

describe("record kinds", () => {
  it("shows a project in a table row with its progress, what affects it and the agents on it", async () => {
    open("/ledger/projects");
    const name = await screen.findByRole("link", { name: "launch" });
    expect(name.getAttribute("href")).toBe("/ledger/projects/launch");
    const r = name.closest("tr")!;
    expect(await within(r).findByRole("img", { name: "1 of 3 commitments done" })).toBeTruthy();
    expect(within(r).getByText("1 decision · 1 rule · 1 person")).toBeTruthy();
    expect(within(r).getByRole("img", { name: "writer" })).toBeTruthy();          // the agent that owns an open one
  });

  it("shows a person with their projects", async () => {
    open("/ledger/people");
    const r = (await screen.findByRole("link", { name: "nora quist" })).closest("tr")!;
    expect(within(r).getByRole("link", { name: "launch" }).getAttribute("href")).toBe("/ledger/projects/launch");
    expect(await within(r).findByText("None")).toBeTruthy();                       // no open commitment
  });

  it("shows a decision with its why, what it affects, every agent that may read it, and who decided", async () => {
    open("/ledger/decisions");
    const r = (await screen.findByText("no video")).closest("tr")!;
    expect(within(r).getByText("one person posts by hand.")).toBeTruthy();
    expect(within(r).getByRole("link", { name: "launch" }).getAttribute("href")).toBe("/ledger/projects/launch");
    const rd = await within(r).findByRole("img", { name: /^Read by/ });
    expect(rd.getAttribute("aria-label")).toMatch(/^Read by writer: 3 reads; builder: 0 reads; coder, revoked: 0 reads since/);
    expect(rd.querySelector('[title^="coder, revoked"]')!.className).toContain("off");
    expect(rd.getAttribute("aria-label")).not.toContain("grok");     // it may not read decisions
    expect(screen.getByRole("columnheader", { name: "Saved by" })).toBeTruthy();
    expect(within(r).getByText("nora quist")).toBeTruthy();
  });

  it("shows rules in a table, each for what it affects or every agent, and filters them by who changed them", async () => {
    open("/ledger/rules");
    const r = (await screen.findByText("post format")).closest("tr")!;
    expect(screen.getByRole("columnheader", { name: "For" })).toBeTruthy();
    expect(within(r).getByRole("link", { name: "launch" })).toBeTruthy();
    expect(within(screen.getByText("voice").closest("tr")!).getByText("Every agent")).toBeTruthy();
    expect(screen.queryByText("Names nothing yet")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Changed by" }), { target: { value: "you" } });
    await waitFor(() => expect(screen.queryByText("post format")).toBeNull());
    expect(screen.getByText("voice")).toBeTruthy();
  });

  it("says so when no row matches the filter", async () => {
    open("/ledger/decisions?by=you");
    expect(await screen.findByText(/Nothing in decisions was changed by you/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(await screen.findByText("no video")).toBeTruthy();
  });

  it.each(["projects", "people", "decisions", "rules"])("has a designed empty state for %s", async (seg) => {
    mock.world.mockResolvedValue(EMPTY);
    open(`/ledger/${seg}`);
    expect(await screen.findByText(`No ${seg} yet.`)).toBeTruthy();
  });
});

// two kinds agents defined, with invented records: an idea and the post that used it
const IDEAS: DefinedKind = {
  kind: "ideas", one: "idea", description: "a post idea from the owner",
  fields: { title: { type: "text", required: true }, status: { type: "enum", values: ["new", "used", "dropped"] },
    source: { type: "url" }, post: { type: "ref", to: "x_posts" } },
  rows: [{ id: "ideas.agents_forget", name: "agents forget", ...row,
    fields: { title: "Agents forget what you told them", status: "used", source: "https://example.com/a", post: "x_posts.x_1205" } }],
};
const POSTS: DefinedKind = {
  kind: "x_posts", one: "x_post", description: "a published post on X",
  fields: { posted: { type: "date" }, idea: { type: "ref", to: "ideas" } },
  rows: [{ id: "x_posts.x_1205", name: "x 1205", ...row, fields: { posted: "2026-12-05", idea: "ideas.agents_forget" } }],
};

describe("a kind an agent defined", () => {
  it("is in the switcher and lists its records with a column per field", async () => {
    mock.world.mockResolvedValue({ ...WORLD, kinds: [IDEAS, POSTS] });
    open("/ledger/ideas");
    const table = await screen.findByRole("table");
    expect(within(table).getAllByRole("columnheader").map((th) => th.textContent)).toEqual(["Name", "Title", "Status", "Source", "Post", "Changed"]);
    expect(within(table).getByRole("link", { name: "agents forget" }).getAttribute("href")).toBe("/ledger/ideas/agents%20forget");
    expect(within(table).getByRole("link", { name: "x 1205" }).getAttribute("href")).toBe("/ledger/x_posts/x%201205");
    expect(within(table).getByRole("link", { name: "example.com/a" }).getAttribute("href")).toBe("https://example.com/a");
    const kinds = screen.getByRole("navigation", { name: "Kinds" });
    expect(within(kinds).getByRole("link", { name: "Ideas" }).getAttribute("aria-current")).toBe("page");
    expect(within(kinds).getByRole("link", { name: "X posts" })).toBeTruthy();
  });

  it("has an empty state, and an unknown kind goes back to the commitments", async () => {
    mock.world.mockResolvedValue({ ...WORLD, kinds: [{ ...IDEAS, rows: [] }] });
    open("/ledger/ideas");
    expect(await screen.findByText("No ideas yet.")).toBeTruthy();
    cleanup();
    open("/ledger/ghosts");
    expect(await screen.findByRole("region", { name: "Overdue" })).toBeTruthy();
    cleanup();
    mock.world.mockRejectedValue(new Error("down"));       // no world: no way to tell the kind is unknown
    open("/ledger/ideas");
    expect(await screen.findByText("Could not load the ledger.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Overdue" })).toBeNull();
  });

  it("shows a record's fields on its entry page", async () => {
    mock.world.mockResolvedValue({ ...WORLD, kinds: [IDEAS, POSTS] });
    mock.entry.mockResolvedValue({ known: true, name: "x 1205", kind: "x_post", history: [],
      fields: { posted: "2026-12-05", idea: "ideas.agents_forget" } });
    open("/ledger/x_posts/x%201205");
    expect(await screen.findByRole("heading", { name: "x 1205" })).toBeTruthy();
    expect(mock.entry).toHaveBeenCalledWith("x 1205", "x_post");
    const idea = screen.getByText("Idea").closest("div")!;
    expect(within(idea).getByRole("link", { name: "agents forget" }).getAttribute("href")).toBe("/ledger/ideas/agents%20forget");
    expect(screen.getByText("Posted").nextElementSibling!.textContent).toBe("5 Dec");
    expect(screen.getByRole("link", { name: "X posts" }).getAttribute("href")).toBe("/ledger/x_posts");
  });
});

describe("your own kind: Add a kind and Edit kind, in the peek", () => {
  const type = (dlg: HTMLElement, label: string, value: string) => fireEvent.change(within(dlg).getByLabelText(label), { target: { value } });

  it("adds and removes field rows, sends the definition, then goes to the new kind", async () => {
    mock.world.mockResolvedValue({ ...WORLD, kinds: [POSTS] });
    mock.saveKind.mockImplementation(() => {
      mock.world.mockResolvedValue({ ...WORLD, kinds: [POSTS, IDEAS] });
      return Promise.resolve({ kind: "ideas", outcome: "applied" });
    });
    open("/ledger/commitments");
    const kinds = await screen.findByRole("navigation", { name: "Kinds" });
    await within(kinds).findByRole("link", { name: "X posts" });
    fireEvent.click(within(kinds).getByRole("button", { name: "Add a kind" }));
    const dlg = await screen.findByRole("dialog", { name: "Add a kind" });
    type(dlg, "Name", "Idea");
    expect((within(dlg).getByLabelText("Plural") as HTMLInputElement).value).toBe("ideas");   // filled from the name
    type(dlg, "What it is", "A post idea");
    type(dlg, "Field 1 name", "title");
    fireEvent.click(within(dlg).getAllByRole("checkbox", { name: "Required" })[0]!);
    const add = within(dlg).getByRole("button", { name: "Add a field" });
    for (let i = 0; i < 3; i++) fireEvent.click(add);
    type(dlg, "Field 2 name", "status");
    type(dlg, "Field 2 type", "enum");
    type(dlg, "Field 2 values", "new, used , ");
    type(dlg, "Field 3 name", "gone");
    type(dlg, "Field 4 name", "post");
    type(dlg, "Field 4 type", "ref");
    expect(within(within(dlg).getByLabelText("Field 4 points to")).getAllByRole("option").map((o) => o.textContent))
      .toEqual(["Points to…", "People", "Projects", "Decisions", "Rules", "Assets", "Facts", "X posts"]);
    type(dlg, "Field 4 points to", "x_posts");
    fireEvent.click(within(dlg).getByRole("button", { name: "Remove field 3" }));
    expect(within(dlg).queryByDisplayValue("gone")).toBeNull();
    expect(within(dlg).getByLabelText("Field 3 name")).toHaveProperty("value", "post");   // the rows close up
    fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mock.saveKind).toHaveBeenCalledWith("ideas", {
      one: "idea", description: "A post idea", new: true,
      fields: { title: { type: "text", required: true }, status: { type: "enum", values: ["new", "used"] }, post: { type: "ref", to: "x_posts" } },
    }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Saved the kind idea.")).toBeTruthy();
    const ideas = await within(kinds).findByRole("link", { name: "Ideas" });
    await waitFor(() => expect(ideas.getAttribute("aria-current")).toBe("page"));
    expect(await screen.findByRole("table")).toBeTruthy();
  });

  it("shows the engine's reason above Save and keeps the peek open; two fields with one name never go out", async () => {
    mock.saveKind.mockRejectedValue(new Error("reserved name: people"));
    open("/ledger/commitments");
    fireEvent.change(await screen.findByLabelText("Kind"), { target: { value: "+" } });   // a phone: the select's last choice
    const dlg = await screen.findByRole("dialog", { name: "Add a kind" });
    type(dlg, "Name", "person");
    type(dlg, "Plural", "people");
    type(dlg, "Field 1 name", "role");
    fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    expect((await within(dlg).findByRole("alert")).textContent).toBe("Ken did not take it: reserved name: people");
    expect(mock.saveKind).toHaveBeenCalledWith("people", expect.objectContaining({ one: "person" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "Add a field" }));
    type(dlg, "Field 2 name", "Role");
    fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    expect((await within(dlg).findByRole("alert")).textContent).toBe("Two fields are called role.");
    expect(mock.saveKind).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("opens Edit kind filled in on a defined kind, never on a built-in one", async () => {
    mock.world.mockResolvedValue({ ...WORLD, kinds: [IDEAS, POSTS] });
    mock.saveKind.mockResolvedValue({ kind: "ideas", outcome: "applied" });
    open("/ledger/projects");
    await screen.findByText("launch");
    expect(screen.queryByRole("button", { name: "Edit kind" })).toBeNull();
    cleanup();
    open("/ledger/ideas");
    fireEvent.click(await screen.findByRole("button", { name: "Edit kind" }));
    const dlg = await screen.findByRole("dialog", { name: "Edit kind" });
    const name = within(dlg).getByLabelText("Name") as HTMLInputElement;
    expect([name.value, name.disabled, (within(dlg).getByLabelText("Plural") as HTMLInputElement).value]).toEqual(["idea", true, "ideas"]);
    expect(within(dlg).getByLabelText("What it is")).toHaveProperty("value", "a post idea from the owner");
    expect([1, 2, 3, 4].map((n) => (within(dlg).getByLabelText(`Field ${n} name`) as HTMLInputElement).value)).toEqual(["title", "status", "source", "post"]);
    expect(within(dlg).getAllByRole("checkbox", { name: "Required" }).map((c) => (c as HTMLInputElement).checked)).toEqual([true, false, false, false]);
    expect(within(dlg).getByLabelText("Field 2 values")).toHaveProperty("value", "new, used, dropped");
    expect(within(dlg).getByLabelText("Field 4 points to")).toHaveProperty("value", "x_posts");
    fireEvent.click(within(dlg).getByRole("button", { name: "Remove field 3" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mock.saveKind).toHaveBeenCalledWith("ideas", {
      one: "idea", description: "a post idea from the owner",
      fields: { title: { type: "text", required: true }, status: { type: "enum", values: ["new", "used", "dropped"] }, post: { type: "ref", to: "x_posts" } },
    }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("entry page", () => {
  it("shows a decision: what, why, its facts, who read it, and your yes as its own History row", async () => {
    mock.entry.mockResolvedValue({
      known: true, name: "no video", kind: "decision", note: "Static images only. Why: one person posts by hand.",
      history: [{ when: isoLocal(NOW - DAY), who: "builder", by: "agent", what: "created", card_id: "c1" }],
    });
    open("/ledger/decisions/no%20video");
    expect(await screen.findByRole("heading", { name: "no video" })).toBeTruthy();
    expect(mock.entry).toHaveBeenCalledWith("no video", "decision");
    expect(screen.getByText("Static images only.")).toBeTruthy();
    expect(screen.getByText("Why").nextElementSibling!.textContent).toBe("one person posts by hand.");
    expect(screen.getByRole("link", { name: "Ask about this" }).getAttribute("href")).toBe("/ask?about=decisions.no_video");
    expect(screen.getByRole("navigation", { name: "Where you are" }).textContent).toBe("Ledger/Decisions/no video");
    const rows = screen.getByRole("heading", { name: "History" }).parentElement!.querySelectorAll("li");
    expect([...rows].map((li) => li.children[1]!.textContent)).toEqual(["You said yes", "builder · Added"]);
    expect(screen.getByText("Source").nextElementSibling!.textContent).toBe("builder");
    expect(await screen.findByRole("img", { name: /writer: 3 reads/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /yes|no|accept/i })).toBeNull();   // it only shows
  });

  it("names what a project is affected by", async () => {
    mock.entry.mockResolvedValue({ known: true, name: "launch", kind: "project", note: "The spring launch.", links: [], history: [] });
    open("/ledger/projects/launch");
    const facts = await screen.findByText("Affected by");
    const dd = facts.closest("div")!;
    expect(within(dd).getByRole("link", { name: "no video" }).getAttribute("href")).toBe("/ledger/decisions/no%20video");
    expect(within(dd).getByRole("link", { name: "post format" })).toBeTruthy();
  });

  it("links an asset only when its url is a web address", async () => {
    mock.entry.mockResolvedValue({ known: true, name: "deck", kind: "asset", url: "javascript:alert(1)", history: [] });
    open("/ledger/assets/deck");
    expect(await screen.findByText("javascript:alert(1)")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "javascript:alert(1)" })).toBeNull();
  });

  it("says so when Ken holds no such record", async () => {
    mock.entry.mockResolvedValue({ known: false, name: "ghost" });
    open("/ledger/people/ghost");
    expect(await screen.findByText(/Ken holds no person with this name/)).toBeTruthy();
  });

  it("says so when the commitment is not found", async () => {
    open("/ledger/commitments/nope");
    expect(await screen.findByText(/Ken holds no commitment with this id/)).toBeTruthy();
  });

  it("says when a done commitment was due, and never calls it overdue", async () => {
    open("/ledger/commitments/t3");
    expect(await screen.findByText(/^Done · it was due/)).toBeTruthy();
    expect(screen.queryByText(/Overdue/)).toBeNull();
  });
});

describe("a commitment's own edits", () => {
  it("changes the deadline in a form in place, and gives the focus back to its button", async () => {
    mock.reschedule.mockResolvedValue({ outcome: "rescheduled" });
    mapi.changes.mockResolvedValue({ since: day(-2), changes: [
      { entry: "t1", kind: "tasks", change: "created", who: "writer", by: "agent", at: isoLocal(NOW - 2 * DAY), task_id: "t1" },
    ] });
    open("/ledger/commitments/t1");
    expect(await screen.findByRole("heading", { name: "Draft the post" })).toBeTruthy();
    expect(await screen.findByText(/· Added$/)).toBeTruthy();
    const btn = screen.getByRole("button", { name: "Change deadline" });
    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const form = screen.getByRole("form", { name: "Change the deadline" });
    expect(document.activeElement).toBe(within(form).getByLabelText("New deadline"));
    expect((within(form).getByLabelText("Time, if any") as HTMLInputElement).value).toBe("");   // a date alone
    fireEvent.change(within(form).getByLabelText("New deadline"), { target: { value: day(-1) } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(within(form).getByRole("alert").textContent).toBe("Pick today or a later date.");
    expect(mock.reschedule).not.toHaveBeenCalled();
    fireEvent.change(within(form).getByLabelText("New deadline"), { target: { value: day(3) } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mock.reschedule).toHaveBeenCalledWith("t1", day(3)));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(document.activeElement).toBe(btn);
    expect(await screen.findByText(/Deadline moved to/)).toBeTruthy();
  });

  it("closes the form on Esc, and puts the focus back on its button", async () => {
    open("/ledger/commitments/t1");
    const btn = await screen.findByRole("button", { name: "Change deadline" });
    fireEvent.click(btn);
    fireEvent.keyDown(screen.getByLabelText("New deadline"), { key: "Escape" });
    expect(screen.queryByRole("form")).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it("keeps the form open with Ken's reason when it does not move the deadline", async () => {
    mock.reschedule.mockResolvedValue({ outcome: "reschedule_invalid", text: "that time has already passed, so I didn't set it" });
    open("/ledger/commitments/t1");
    fireEvent.click(await screen.findByRole("button", { name: "Change deadline" }));
    const form = screen.getByRole("form", { name: "Change the deadline" });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("Ken did not take it: that time has already passed, so I didn't set it");
    expect(screen.getByRole("form")).toBeTruthy();
  });

  it("says a card waits when Ken asks first", async () => {
    mock.reschedule.mockResolvedValue({ outcome: "pending" });
    open("/ledger/commitments/t1");
    fireEvent.click(await screen.findByRole("button", { name: "Change deadline" }));
    fireEvent.click(within(screen.getByRole("form")).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Ken asks you first: see Home.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
  });

  it("reassigns from people and agents, and keeps the form open when Ken says no", async () => {
    mock.assign.mockResolvedValueOnce({ outcome: "no_task", text: "that task is no longer open" })
      .mockResolvedValueOnce({ outcome: "assigned" });
    open("/ledger/commitments/t1");
    fireEvent.click(await screen.findByRole("button", { name: "Reassign" }));
    const form = screen.getByRole("form", { name: "Reassign" });
    await within(form).findByRole("radio", { name: "builder" });
    expect((within(form).getByRole("radio", { name: "You" }) as HTMLInputElement).checked).toBe(true);   // the owner now
    expect((within(form).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(form).getByRole("radio", { name: "nora quist" }));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toContain("that task is no longer open");
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(mock.assign).toHaveBeenLastCalledWith("t1", "nora quist");
    expect(await screen.findByText("Given to nora quist")).toBeTruthy();
  });

  it("marks done on the entry page and keeps the actions in place; a no from Ken undoes it", async () => {
    mapi.completeTask.mockResolvedValueOnce({ outcome: "invalid", text: "it waits on an open commitment" })
      .mockResolvedValueOnce({ outcome: "completed" });
    open("/ledger/commitments/t2");                                  // overdue
    expect(await screen.findByText(/^Overdue · it was due/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    expect(await screen.findByText("Could not mark it done: it waits on an open commitment")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mark done" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    expect(await screen.findByText(/^Done · it was due/)).toBeTruthy();   // the same line, in the same place
    expect(screen.queryByText(/^Overdue · it was due/)).toBeNull();
    expect((screen.getByRole("button", { name: "Done" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Reassign" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("adds no line under the title when a commitment that is not late is marked done", async () => {
    mapi.completeTask.mockResolvedValue({ outcome: "completed" });
    open("/ledger/commitments/t1");
    const head = (await screen.findByRole("heading", { name: "Draft the post" })).parentElement!;
    const before = head.children.length;
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    await screen.findByText("Marked done: Draft the post");
    expect(head.children.length).toBe(before);
  });
});

describe("the peek: a name opens its entry", () => {
  beforeEach(() => {
    mock.entry.mockResolvedValue({ known: true, name: "launch", kind: "project", note: "The spring launch.", links: [], history: [
      { when: isoLocal(NOW - DAY), who: "builder", by: "agent", what: "created" }] });
  });

  it("opens a project from its table row, marks the row, and Esc closes it and puts the focus back", async () => {
    open("/ledger/projects");
    const name = await screen.findByRole("link", { name: "launch" });
    name.focus();
    fireEvent.click(name);
    const dlg = await screen.findByRole("dialog", { name: "launch" });
    expect(await within(dlg).findByText("The spring launch.")).toBeTruthy();
    expect(within(dlg).getByText("Project")).toBeTruthy();                                   // the kind, in its head
    expect(within(dlg).getByRole("link", { name: "Open the full page" }).getAttribute("href")).toBe("/ledger/projects/launch");
    expect(within(dlg).getByText(/^builder added it · updated /)).toBeTruthy();
    expect(name.closest("tr")!.hasAttribute("data-pk")).toBe(true);
    expect(name.getAttribute("aria-current")).toBe("true");
    fireEvent.keyDown(dlg, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(name);
    expect(name.closest("tr")!.hasAttribute("data-pk")).toBe(false);
  });

  it("leaves a Cmd/Ctrl-click or a middle click to the browser: the full page", async () => {
    open("/ledger/projects");
    const name = await screen.findByRole("link", { name: "launch" });
    expect(fireEvent.click(name, { metaKey: true })).toBe(true);                             // not prevented
    expect(fireEvent.click(name, { ctrlKey: true })).toBe(true);
    expect(fireEvent.click(name, { button: 1 })).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a link inside it in the same panel, with Back", async () => {
    mock.entry.mockResolvedValueOnce({ known: true, name: "no video", kind: "decision", note: "Static images only. Why: one person posts by hand.", history: [] });
    open("/ledger/decisions");
    fireEvent.click(await screen.findByRole("link", { name: "no video" }));
    const dlg = await screen.findByRole("dialog");
    fireEvent.click(await within(dlg).findByRole("link", { name: "launch" }));
    expect(await screen.findByRole("dialog", { name: "launch" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("dialog", { name: "no video" })).toBeTruthy();
  });

  it("opens a commitment from its row, with its facts and its last changes", async () => {
    mapi.changes.mockResolvedValue({ since: day(-2), changes: [
      { entry: "t2", kind: "tasks", change: "created", who: "writer", by: "agent", at: isoLocal(NOW - 2 * DAY), task_id: "t2" },
    ] });
    open("/ledger/commitments");
    fireEvent.click(await screen.findByRole("link", { name: "Send the deck" }));
    const dlg = await screen.findByRole("dialog", { name: "Send the deck" });
    expect(within(dlg).getByText(/^Overdue · it was due/)).toBeTruthy();
    expect(within(dlg).getByText("Part of").nextElementSibling!.textContent).toBe("launch");
    expect(await within(dlg).findByText("writer")).toBeTruthy();
    expect(within(dlg).getByText(/^writer added it · updated /)).toBeTruthy();
  });
});

describe("helpers", () => {
  it("gives a closed commitment the lane of the day it closed, never overdue", () => {
    const t = (completed: string | null, status: Task["status"] = "done"): Task =>
      task("x", "x", { lane: undefined, status, deadline: day(-5), completed });
    expect(laneOf(t(isoLocal(NOW)), NOW)).toBe("today");
    expect(laneOf(t(isoLocal(NOW - 2 * DAY)), NOW)).toBe("this week");
    expect(laneOf(t(isoLocal(NOW), "dropped"), NOW)).toBe("today");
    expect(laneOf(t(null), NOW)).toBe("this week");
  });

  it("gives a deadline its lane, a date alone due all day", () => {
    expect(deadlineLane(day(-1), NOW)).toBe("overdue");
    expect(deadlineLane(day(0), NOW)).toBe("today");
    expect(deadlineLane(day(3), NOW)).toBe("this week");
    expect(deadlineLane(day(30), NOW)).toBe("someday");
    expect(deadlineLane(null, NOW)).toBe("someday");
  });

  it("shows a time only when the deadline has one", () => {
    expect(dueLabel({ deadline: day(0) }, NOW)).toBe("Today");
    expect(dueLabel({ deadline: `${day(0)}T18:00` }, NOW)).toBe("Today · 18:00");
  });

  it("lists every live agent that may read a kind, with its lookups of that entry", () => {
    const agents = [agent("writer", ["read:projects"]), agent("old", ["read"], false), { ...agent("gone", ["read"]), revoked: true }];
    const reads: Reader[] = [{ who: "writer", reads: 2, named: { launch: 2 } }, { who: "grok", reads: 1, named: { no_video: 1 } }];
    expect(readersOf("launch", "projects", reads, agents)).toEqual([
      { who: "writer", n: 2, revoked: false }, { who: "old", n: 0, revoked: true }]);
    expect(readersOf("no_video", "decisions", reads, agents)).toEqual([
      { who: "grok", n: 1, revoked: false }, { who: "old", n: 0, revoked: true }]);
  });

  it("keys a name as Ken does, and splits a decision at its why", () => {
    expect(keyOf("Post-Format")).toBe("post_format");
    expect(keyOf("  no video ")).toBe("no_video");
    expect(splitWhy("No video. Why: it takes hours.")).toEqual(["No video.", "it takes hours."]);
    expect(splitWhy("No video.")).toEqual(["No video.", ""]);
  });
});
