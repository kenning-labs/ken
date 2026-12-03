// @vitest-environment jsdom
// The Ledger with the engine's tools mocked: each kind's main state and its empty state, the "Changed by"
// filter, an entry page, and a commitment's light edits in the peek.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { Ledger } from "../pages/Ledger";
import { Toasts } from "../parts";
import { DAY, isoLocal } from "../time";
import { type Ruling, type Task, type World, laneOf, ledger, readersOf } from "./data";

vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), completeTask: vi.fn(), changes: vi.fn() },
}));
vi.mock("./data", async (real) => ({
  ...(await real<typeof import("./data")>()),
  ledger: { world: vi.fn(), tasks: vi.fn(), reads: vi.fn(), entry: vi.fn(), reschedule: vi.fn(), assign: vi.fn() },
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
  decisions: [ruling("decisions", "no video", "Static images only.", [{ name: "launch", kind: "project" }], { owner: "nora quist" })],
  preferences: [
    ruling("preferences", "post format", "A hook and up to 3 replies.", [{ name: "launch", kind: "project" }]),
    ruling("preferences", "voice", "Plain words.", [], { who: "owner", by: "owner" }),
  ],
};
const task = (id: string, text: string, extra: Partial<Task> = {}): Task =>
  ({ id, text, status: "open", lane: "today", deadline: day(0), project: "launch", owner: null, created: isoLocal(NOW - 2 * DAY), ...extra });
const TASKS: Task[] = [
  task("t1", "Draft the post"),
  task("t2", "Send the deck", { lane: "overdue", deadline: day(-2), owner: "writer", owner_type: "agent" }),
  task("t3", "Ship the page", { status: "done", lane: undefined, completed: isoLocal(NOW - DAY), deadline: day(-1) }),
];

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
    { who: "writer", reads: 3, world: 2, kinds: ["decisions", "projects"], named: { "no video": 1 } },
    { who: "builder", reads: 1, world: 1, kinds: null },
  ] });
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
    const late = screen.getByRole("region", { name: "Overdue" });
    expect(within(late).getByText("Send the deck")).toBeTruthy();
    expect(within(late).getByText("writer")).toBeTruthy();
    // a closed commitment keeps the lane of its deadline
    expect(within(late).getByText("Ship the page")).toBeTruthy();
    expect(screen.getByRole("link", { name: /All/ }).textContent).toContain("3");
    fireEvent.click(screen.getByRole("checkbox", { name: "Done: Draft the post" }));
    expect(mapi.completeTask).toHaveBeenCalledWith("t1");
    expect(screen.getByRole("checkbox", { name: "Done: Draft the post" }).getAttribute("aria-checked")).toBe("true");
    expect(await screen.findByText("Marked done: Draft the post")).toBeTruthy();
  });

  it("shows only the open ones in the Open scope", async () => {
    open("/ledger/commitments?scope=open");
    await screen.findByText("Draft the post");
    expect(screen.queryByText("Ship the page")).toBeNull();
  });

  it("says what fills the board when there is none", async () => {
    mock.tasks.mockResolvedValue({ tasks: [] });
    open("/ledger/commitments");
    expect(await screen.findByText("No commitments yet.")).toBeTruthy();
  });
});

describe("record kinds", () => {
  it("shows a project with its progress and what affects it", async () => {
    open("/ledger/projects");
    const card = (await screen.findByText("launch")).closest("a")!;
    expect(card.getAttribute("href")).toBe("/ledger/projects/launch");
    expect(await within(card).findByText("1 of 3 commitments done")).toBeTruthy();
    expect(within(card).getByText("1 decision · 1 rule · 1 person")).toBeTruthy();
  });

  it("shows a person with their projects", async () => {
    open("/ledger/people");
    const card = (await screen.findByText("nora quist")).closest("a")!;
    expect(within(card).getByText("launch")).toBeTruthy();
    expect(await within(card).findByText("0 open commitments")).toBeTruthy();
  });

  it("shows a decision with what it affects, who read it and who decided", async () => {
    open("/ledger/decisions");
    const r = (await screen.findByText("no video")).closest("li")!;
    expect(within(r).getByRole("link", { name: "launch" }).getAttribute("href")).toBe("/ledger/projects/launch");
    expect(await within(r).findByRole("img", { name: "Read by writer, 3 reads; builder, 1 read" })).toBeTruthy();
    expect(within(r).getByText("Decided")).toBeTruthy();
    expect(within(r).getByText("nora quist")).toBeTruthy();
  });

  it("shows rules as tiles and filters them by who changed them", async () => {
    open("/ledger/rules");
    expect(await screen.findByText("post format")).toBeTruthy();
    expect(screen.getByText("voice")).toBeTruthy();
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

describe("entry page", () => {
  it("shows a decision: its facts, who read it and its history", async () => {
    mock.entry.mockResolvedValue({
      known: true, name: "no video", kind: "decisions.no_video", note: "Static images only.",
      history: [{ when: isoLocal(NOW - DAY), who: "builder", by: "agent", what: "created", card_id: "c1" }],
    });
    open("/ledger/decisions/no%20video");
    expect(await screen.findByRole("heading", { name: "no video" })).toBeTruthy();
    expect(mock.entry).toHaveBeenCalledWith("no video", "decision");
    expect(screen.getByRole("link", { name: "Ask about this" }).getAttribute("href")).toBe("/ask?about=decisions.no_video");
    expect(await screen.findByText("Added by builder")).toBeTruthy();
    expect(screen.getByText("You said yes on its card")).toBeTruthy();
    expect(await screen.findByRole("img", { name: /writer, 3 reads/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /yes|no|accept/i })).toBeNull();   // it only shows
  });

  it("names what a project is affected by", async () => {
    mock.entry.mockResolvedValue({ known: true, name: "launch", note: "The spring launch.", links: [], history: [] });
    open("/ledger/projects/launch");
    const facts = await screen.findByText("Affected by");
    const dd = facts.closest("div")!;
    expect(within(dd).getByRole("link", { name: "no video" }).getAttribute("href")).toBe("/ledger/decisions/no%20video");
    expect(within(dd).getByRole("link", { name: "post format" })).toBeTruthy();
  });

  it("says so when Ken holds no such record", async () => {
    mock.entry.mockResolvedValue({ known: false, name: "ghost" });
    open("/ledger/people/ghost");
    expect(await screen.findByText(/Ken holds no person with this name/)).toBeTruthy();
  });

  it("changes a commitment's deadline in the peek", async () => {
    mock.reschedule.mockResolvedValue({ outcome: "rescheduled" });
    mapi.changes.mockResolvedValue({ since: day(-2), changes: [
      { entry: "t1", kind: "tasks", change: "created", who: "writer", by: "agent", at: isoLocal(NOW - 2 * DAY), task_id: "t1" },
    ] });
    open("/ledger/commitments/t1");
    expect(await screen.findByRole("heading", { name: "Draft the post" })).toBeTruthy();
    expect(await screen.findByText("Added by writer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change deadline" }));
    const dlg = await screen.findByRole("dialog");
    fireEvent.change(within(dlg).getByLabelText("By which day"), { target: { value: day(3) } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mock.reschedule).toHaveBeenCalledWith("t1", day(3)));
  });

  it("says so when the commitment is not found", async () => {
    open("/ledger/commitments/nope");
    expect(await screen.findByText(/Ken holds no commitment with this id/)).toBeTruthy();
  });
});

describe("helpers", () => {
  it("gives a closed commitment the lane of its deadline", () => {
    const t = (deadline: string | null): Task => task("x", "x", { lane: undefined, status: "done", deadline });
    expect(laneOf(t(day(-1)), NOW)).toBe("overdue");
    expect(laneOf(t(day(0)), NOW)).toBe("today");
    expect(laneOf(t(day(3)), NOW)).toBe("this week");
    expect(laneOf(t(day(30)), NOW)).toBe("someday");
    expect(laneOf(t(null), NOW)).toBe("someday");
  });

  it("counts an agent's reads only for the kinds it may read", () => {
    const rs = [
      { who: "writer", reads: 2, world: 2, kinds: ["projects"] },
      { who: "grok", reads: 1, world: 0, kinds: null, named: { "no video": 1 } },
    ];
    expect(readersOf("no video", "decisions", rs)).toEqual([{ who: "grok", n: 1 }]);
    expect(readersOf("launch", "projects", rs)).toEqual([{ who: "writer", n: 2 }]);
  });
});
