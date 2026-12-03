// @vitest-environment jsdom
// Home with the engine's tools mocked: the card flow, your lane on the timeline, and the Done tick.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Card, type Commitment, api } from "../api";
import { Home } from "../pages/Home";
import { isoLocal } from "../time";
import { buildLanes } from "./model";

vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), tasks: vi.fn(), changes: vi.fn(), decide: vi.fn(), completeTask: vi.fn(), context: vi.fn(), whoIs: vi.fn() },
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
      <MemoryRouter><Home /></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.changes.mockResolvedValue({ since: isoLocal(NOW), changes: [] });
  mock.tasks.mockResolvedValue({ tasks: [], open_questions: 0 });
  mock.pending.mockResolvedValue([]);
});
afterEach(cleanup);

describe("Needs you", () => {
  it("answers the front card and shows the next one in the same slot", async () => {
    mock.pending.mockResolvedValueOnce([card("c1", "nina"), card("c2", "omar")]).mockResolvedValue([card("c2", "omar")]);
    mock.decide.mockResolvedValue({ outcome: "applied" });
    renderHome();
    const slot = (await screen.findByText("Add nina?")).closest(".nslot") as HTMLElement;
    expect(slot).not.toBeNull();
    fireEvent.click(within(slot).getByRole("button", { name: "Yes, add" }));
    expect(mock.decide).toHaveBeenCalledWith("c1", true);
    // the next card takes the same slot node, so the page keeps its height
    expect((await within(slot).findByText("Add omar?")).closest(".nslot")).toBe(slot);
    expect(within(slot).queryByText("Add nina?")).toBeNull();
    expect(await screen.findByRole("button", { name: /You answered · 1/ })).toBeTruthy();
  });

  it("puts the card back when the answer fails", async () => {
    mock.pending.mockResolvedValue([card("c1", "nina")]);
    mock.decide.mockRejectedValue(new Error("decide: the engine answered 500"));
    renderHome();
    fireEvent.click(await screen.findByRole("button", { name: "No" }));
    expect(await screen.findByText("Add nina?")).toBeTruthy();
  });
});

describe("Since you left", () => {
  it("always shows your lane, empty or not", async () => {
    const lanes = buildLanes({ changes: [], cards: [], tasks: [], session: { answers: {}, ticks: {} }, since: NOW - 1e6, now: NOW });
    expect(lanes.map((l) => l.key)).toEqual(["you"]);
    const mine = buildLanes({
      changes: [
        { entry: "launch", kind: "projects", change: "updated", who: "owner", by: "owner", at: isoLocal(NOW - 6e5) },
        { entry: "nina", kind: "people", change: "created", who: "writer", by: "agent", at: isoLocal(NOW - 5e5) },
      ],
      cards: [], tasks: [], session: { answers: {}, ticks: {} }, since: NOW - 1e6, now: NOW,
    });
    expect(mine.map((l) => l.key)).toEqual(["writer", "you"]);
    expect(mine[1]!.items.map((i) => i.entry)).toEqual(["launch"]);
    renderHome();
    expect(await screen.findByText("Nothing from you yet")).toBeTruthy();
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
    // your tick lands in your row on the timeline
    expect(await screen.findByText("marked done")).toBeTruthy();
  });
});
