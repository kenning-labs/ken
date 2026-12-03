// @vitest-environment jsdom
// Ask with the engine mocked: the composer, a turn read until it ends, the thumbs, a card thread, ?about=,
// and each message type, drawn from data the engine's own contracts filled (FX, from ask.CONTRACTS).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Card, api } from "../api";
import { Ask } from "../pages/Ask";
import { Toasts } from "../parts";
import { POLL, type Turn, turns } from "./client";

vi.mock("./client", async (real) => ({
  ...(await real<typeof import("./client")>()),
  turns: { start: vi.fn(), get: vi.fn(), stop: vi.fn(), thumb: vi.fn(), thread: vi.fn() },
}));
vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), decide: vi.fn(), context: vi.fn(), whoIs: vi.fn(), tasks: vi.fn(), changes: vi.fn(), reads: vi.fn(), completeTask: vi.fn() },
}));
const T = vi.mocked(turns);
const A = vi.mocked(api);

// the data of each message type, as the engine's builders fill it (engine/src/ken/ask.py CONTRACTS)
const FX = {"entry": {"kind": "project", "name": "atlas", "note": "The Atlas launch.", "links": [{"kind": "person", "name": "Mira", "rel": "member"}], "updated": "2026-12-01T10:00", "by": "owner"}, "person": {"name": "Mira", "note": "Mira runs the print shop.", "links": [{"kind": "project", "name": "atlas", "rel": "member"}], "commitments": [{"kind": "commitment", "id": "t1", "name": "Send the deck to Mira", "deadline": "2026-12-02T17:00", "lane": "overdue", "status": "open", "owner": "Mira", "project": "atlas"}, {"kind": "commitment", "id": "t3", "name": "Draft the agenda", "deadline": null, "lane": "someday", "status": "done", "owner": "Mira", "project": "atlas"}]}, "table": {"of": "commitments", "rows": [{"kind": "commitment", "id": "t1", "name": "Send the deck to Mira", "deadline": "2026-12-02T17:00", "lane": "overdue", "status": "open", "owner": "Mira", "project": "atlas"}, {"kind": "commitment", "id": "t2", "name": "Book the venue", "deadline": "2026-12-04", "lane": "this week", "status": "open", "owner": null, "project": "atlas"}, {"kind": "commitment", "id": "t3", "name": "Draft the agenda", "deadline": null, "lane": "someday", "status": "done", "owner": "Mira", "project": "atlas"}]}, "changes": {"of": "changes", "rows": [{"kind": "projects", "name": "atlas", "change": "updated", "who": "writer", "by": "agent", "at": "2026-12-01T09:00"}, {"kind": "projects", "name": "atlas", "change": "updated", "who": "writer", "by": "agent", "at": "2026-12-02T09:00"}, {"kind": "projects", "name": "atlas", "change": "updated", "who": "writer", "by": "agent", "at": "2026-12-03T09:00"}, {"kind": "tasks", "name": "Book the venue", "change": "created", "who": "owner", "by": "owner", "at": "2026-12-03T11:00", "id": "t2"}]}, "chart": {"unit": "changes", "points": [{"day": "2026-12-01", "n": 1}, {"day": "2026-12-02", "n": 1}, {"day": "2026-12-03", "n": 2}]}, "timeline": {"events": [{"what": "Drafted three posts", "when": "2026-12-03T07:42"}, {"what": "Opened the gateway PR", "when": "2026-12-03T10:15"}]}, "diff": {"kind": "person", "name": "Mira", "field": "note", "was": "Mira prints.", "now": "Mira runs the print shop.", "who": "owner", "by": "owner", "when": "2026-12-01T10:00", "why": "she took over the shop"}, "group": {"by": "owner", "groups": [{"key": "Mira", "rows": [{"kind": "commitment", "id": "t1", "name": "Send the deck to Mira", "deadline": "2026-12-02T17:00", "lane": "overdue", "status": "open", "owner": "Mira", "project": "atlas"}, {"kind": "commitment", "id": "t3", "name": "Draft the agenda", "deadline": null, "lane": "someday", "status": "done", "owner": "Mira", "project": "atlas"}]}, {"key": null, "rows": [{"kind": "commitment", "id": "t2", "name": "Book the venue", "deadline": "2026-12-04", "lane": "this week", "status": "open", "owner": null, "project": "atlas"}]}]}, "progress": {"project": {"kind": "project", "name": "atlas"}, "done": 1, "open": 2, "overdue": 1, "next": {"kind": "commitment", "id": "t1", "name": "Send the deck to Mira", "deadline": "2026-12-02T17:00", "lane": "overdue", "status": "open", "owner": "Mira", "project": "atlas"}}, "choice": {"options": [{"name": "Al Brandt"}, {"name": "Al Okafor"}]}, "none": {"searched": ["find", "who_is"], "closest": [{"name": "Mira"}]}, "sources": [{"kind": "commitment", "id": "t1", "name": "Send the deck to Mira"}, {"kind": "commitment", "id": "t2", "name": "Book the venue"}, {"kind": "commitment", "id": "t3", "name": "Draft the agenda"}, {"kind": "person", "name": "Mira"}]};

let n = 0;
const turn = (over: Partial<Turn> = {}): Turn => ({
  turn_id: `t${++n}`, thread: "chat", card_id: null, text: "what is open?", status: "done", steps: [],
  lead: "Here it is.", more: [], type: "text", data: null, sources: [], jev: null, thumb: null,
  at: "2026-12-03T10:00", done_at: "2026-12-03T10:00", ...over,
});
const working = (over: Partial<Turn> = {}) => turn({ status: "working", lead: null, ...over });

function renderAsk(url = "/ask") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}><Ask /></MemoryRouter>
      <Toasts />
    </QueryClientProvider>,
  );
}
const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const setVisible = (v: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(POLL, { first: 5, max: 20, grow: 1.5 });
  T.thread.mockResolvedValue([]);
  A.pending.mockResolvedValue([]);
  setVisible("visible");
});
afterEach(cleanup);

describe("the composer", () => {
  it("sits under the title in an empty Ask, with one grey line and no suggestions", async () => {
    renderAsk();
    expect(await screen.findByText(/Ken answers from your ledger/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
    expect(document.querySelector(".askp.first")).not.toBeNull();
  });

  it("sends on Enter, adds a line on Shift+Enter, and keeps your line breaks", async () => {
    T.start.mockResolvedValue(working({ text: "first line\nsecond line" }));
    T.get.mockResolvedValue(turn({ text: "first line\nsecond line", lead: "Noted." }));
    renderAsk();
    await screen.findByText(/Ken answers from your ledger/);
    type("first line");
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false);
    fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
    expect(T.start).not.toHaveBeenCalled();
    type("first line\nsecond line");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(T.start).toHaveBeenCalledTimes(1);
    expect(T.start).toHaveBeenCalledWith("first line\nsecond line", "chat", undefined);
    expect(box().value).toBe("");
    const mine = await screen.findByText((_, el) => el?.className === "mu" && el.textContent === "first line\nsecond line");
    expect(mine).toBeTruthy();
    expect(await screen.findByText("Noted.")).toBeTruthy();
    expect(document.querySelector(".askp.first")).toBeNull();   // docked at the bottom now
  });

  it("grows to 8 lines, then scrolls inside", async () => {
    let h = 76;
    const spy = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(() => h);
    renderAsk();
    await screen.findByText(/Ken answers from your ledger/);
    type("one\ntwo");
    expect(box().style.height).toBe("76px");
    expect(box().style.overflowY).toBe("hidden");
    h = 24 * 12 + 28;
    type("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12");
    expect(box().style.height).toBe("220px");
    expect(box().style.overflowY).toBe("auto");
    spy.mockRestore();
  });

  it("is Stop while a turn works; Stop keeps the steps and offers Retry", async () => {
    const w = working({ text: "plan my week", steps: [{ tool: "tasks", title: "List tasks", write: false }] });
    T.thread.mockResolvedValue([w]);
    T.get.mockResolvedValue(w);
    const stopped: Turn = { ...w, status: "stopped", lead: "You stopped Ken. What it did before that is listed below." };
    T.stop.mockImplementation(async () => (T.get.mockResolvedValue(stopped), stopped));
    renderAsk();
    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    type("and next week?");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(T.start).not.toHaveBeenCalled();   // one turn at a time: the words wait in the box
    fireEvent.click(stop);
    expect(T.stop).toHaveBeenCalledWith(w.turn_id);
    expect(await screen.findByText("Stopped")).toBeTruthy();
    expect(screen.getByText("List tasks")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(box().value).toBe("and next week?");
    T.start.mockResolvedValue(working({ text: "plan my week" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(T.start).toHaveBeenCalledWith("plan my week", "chat", undefined);
  });

  it("keeps your words in the box when the engine refuses them", async () => {
    T.start.mockRejectedValue(new Error("this holds a secret (openai key): remove it and send again"));
    renderAsk();
    await screen.findByText(/Ken answers from your ledger/);
    type("my key is sk-placeholder");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByText(/Not sent: this holds a secret/)).toBeTruthy();
    expect(box().value).toBe("my key is sk-placeholder");
  });
});

describe("a working turn", () => {
  it("shows the steps so far, then the answer", async () => {
    const w = working({ text: "what is open?" });
    T.start.mockResolvedValue(w);
    T.get
      .mockResolvedValueOnce({ ...w, steps: [{ tool: "tasks", title: "List tasks", write: false }, { tool: "find", title: "Search", write: false }] })
      .mockResolvedValue(turn({ ...w, status: "done", lead: "Three are open.", type: "table", data: FX.table, steps: [{ tool: "tasks", title: "List tasks", write: false }] }));
    renderAsk();
    await screen.findByText(/Ken answers from your ledger/);
    type("what is open?");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByRole("status", { name: "Ken is working" })).toBeTruthy();
    expect(await screen.findByText("Search")).toBeTruthy();   // the step working now
    expect(screen.getByText("List tasks")).toBeTruthy();
    expect(await screen.findByText("Three are open.")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Ken is working" })).toBeNull();
    expect(screen.queryByText("List tasks")).toBeNull();   // a done answer lists only its writes
    expect(T.get.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("shows a failed turn honestly, with Retry", async () => {
    const w = working({ text: "add: call the printer" });
    T.thread.mockResolvedValue([w]);
    T.get.mockResolvedValue({
      ...w, status: "failed", lead: "Ken stopped before it finished (the model did not answer).",
      steps: [{ tool: "add_task", title: "Add a task", write: true, outcome: "queued", ok: true, text: "Add a task: sent, Ken still applies it" }],
    });
    renderAsk();
    expect(await screen.findByText("Not finished")).toBeTruthy();
    expect(screen.getByText("Add a task: sent, Ken still applies it")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Good pick" })).toBeNull();
    T.start.mockResolvedValue(working({ text: w.text }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(T.start).toHaveBeenCalledWith("add: call the printer", "chat", undefined);
  });

  it("stops reading while the tab is hidden and reads again when it shows", async () => {
    const w = working();
    T.thread.mockResolvedValue([w]);
    T.get.mockResolvedValue(w);
    setVisible("hidden");
    renderAsk();
    await screen.findByRole("button", { name: "Stop" });
    await act(() => new Promise((r) => setTimeout(r, 60)));
    expect(T.get).not.toHaveBeenCalled();
    T.get.mockResolvedValue(turn({ ...w, status: "done", lead: "Back again." }));
    act(() => setVisible("visible"));
    expect(await screen.findByText("Back again.")).toBeTruthy();
  });
});

describe("thumbs", () => {
  it("show on the last answer and send one request per click", async () => {
    const a = turn({ lead: "First.", type: "table", data: FX.table, jev: { pick: "table", confidence: 0.9, by: "jev", options: ["text", "table"] } });
    const b = turn({ lead: "Second." });
    T.thread.mockResolvedValue([a, b]);
    T.thumb.mockImplementation(async (id, thumb) => ({ ...b, turn_id: id, thumb }));
    renderAsk();
    await screen.findByText("Second.");
    const groups = document.querySelectorAll(".thb");
    expect(groups).toHaveLength(2);
    expect(groups[0]!.classList.contains("last")).toBe(false);   // an older answer: on hover and focus only
    expect(groups[1]!.classList.contains("last")).toBe(true);
    expect(groups[0]!.getAttribute("aria-label")).toBe("Table · picked by Jev. Was it right?");
    const up = within(groups[1] as HTMLElement).getByRole("button", { name: "Good pick" });
    fireEvent.click(up);
    expect(T.thumb).toHaveBeenCalledTimes(1);
    expect(T.thumb).toHaveBeenCalledWith(b.turn_id, "up");
    await waitFor(() => expect(up.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(up);   // a second click takes it back
    expect(T.thumb).toHaveBeenCalledTimes(2);
    expect(T.thumb).toHaveBeenLastCalledWith(b.turn_id, null);
  });
});

describe("a card thread", () => {
  const card: Card = {
    card_id: "c1", question: "Nina, a designer", kind: "people.nina", title: "New person", subject: "nina",
    at: "2026-12-03T09:00", who: "writer", current: null,
    show: { question: "Add nina?", yes: "Yes, add", no: "No", done: ["Added nina", "Did not add nina"] },
  };

  it("answers the card with decide, not with a turn", async () => {
    A.pending.mockResolvedValueOnce([card, { ...card, card_id: "c2" }]).mockResolvedValue([{ ...card, card_id: "c2" }]);
    A.decide.mockResolvedValue({ outcome: "applied" });
    A.whoIs.mockResolvedValue({ known: false, name: "nina" });
    renderAsk("/ask?card=c1");
    expect(await screen.findByPlaceholderText("Ask about this card")).toBeTruthy();
    const head = (await screen.findByText("Add nina?", { selector: ".cth .q" })).closest(".cth") as HTMLElement;
    expect(T.thread).toHaveBeenCalledWith("card:c1");
    fireEvent.click(within(head).getByRole("button", { name: "Yes, add" }));
    expect(A.decide).toHaveBeenCalledWith("c1", true);
    expect(T.start).not.toHaveBeenCalled();
    expect(await within(head).findByText(/^Added nina · \d\d:\d\d$/)).toBeTruthy();
    expect(within(head).getByRole("link", { name: "Back to Needs you (1)" }).getAttribute("href")).toBe("/");
  });

  it("asks about the card through the card's own thread", async () => {
    A.pending.mockResolvedValue([card]);
    A.whoIs.mockResolvedValue({ known: false, name: "nina" });
    T.start.mockResolvedValue(working({ thread: "card:c1", card_id: "c1", text: "who is she?" }));
    T.get.mockResolvedValue(working({ thread: "card:c1", card_id: "c1", text: "who is she?" }));
    renderAsk("/ask?card=c1");
    await screen.findByText("Add nina?", { selector: ".cth .q" });
    type("who is she?");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(T.start).toHaveBeenCalledWith("who is she?", "card:c1", "c1");
    expect(A.decide).not.toHaveBeenCalled();
  });
});

describe("?about=", () => {
  it("fills the box with a question about the entry and sends nothing", async () => {
    renderAsk("/ask?about=projects.ken_gtm");
    await waitFor(() => expect(box().value).toBe("What do you know about ken gtm?"));
    expect(T.start).not.toHaveBeenCalled();
    expect(T.thread).not.toHaveBeenCalled();   // a new thread
    expect(document.querySelector(".askp.first")).not.toBeNull();
  });

  it("names a commitment by its text", async () => {
    A.context.mockResolvedValue({ task: { text: "Book the venue", deadline: null, owner: null, status: "open" } });
    renderAsk("/ask?about=4f2a9c");
    await waitFor(() => expect(box().value).toBe("What do you know about Book the venue?"));
    expect(A.context).toHaveBeenCalledWith("4f2a9c");
    expect(T.start).not.toHaveBeenCalled();
  });
});

describe("each message type", () => {
  const show = async (over: Partial<Turn>) => {
    T.thread.mockResolvedValue([turn(over)]);
    renderAsk();
    return (await screen.findByText(over.lead ?? "Here it is.")).closest(".mkn") as HTMLElement;
  };

  it("entry: the card, its links as dotted names that open the peek", async () => {
    A.whoIs.mockResolvedValue({ known: true, name: "Mira", kind: "person", note: "Mira runs the print shop.", links: [], history: [] });
    const m = await show({ lead: "Atlas is a launch.", type: "entry", data: FX.entry });
    expect(within(m).getByText("atlas", { selector: ".en" })).toBeTruthy();
    expect(within(m).getByText("The Atlas launch.")).toBeTruthy();
    fireEvent.click(within(m).getByRole("button", { name: "Mira" }));
    expect(A.whoIs).toHaveBeenCalledWith("Mira");
    const peek = await screen.findByRole("dialog");
    expect(await within(peek).findByText("Mira runs the print shop.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Mira" })).toBeNull();   // nothing navigates away from Ask
  });

  it("person: the note and the commitments, with the sources it does not show", async () => {
    const m = await show({ lead: "Here is Mira.", type: "person", data: FX.person, sources: FX.sources });
    expect(within(m).getAllByText("Mira").length).toBeGreaterThan(0);
    expect(within(m).getByRole("button", { name: "Send the deck to Mira" })).toBeTruthy();
    expect(within(m).getByText(/^Overdue · /)).toBeTruthy();
    const from = m.querySelector(".srcs") as HTMLElement;
    expect(from.textContent).toBe("From Book the venue");   // the rest is in the card already
  });

  it("table: commitments, with their due and owner", async () => {
    const m = await show({ lead: "Three are open.", type: "table", data: FX.table });
    expect(within(m).getByRole("columnheader", { name: "Commitment" })).toBeTruthy();
    expect(within(m).getAllByRole("row")).toHaveLength(4);
    expect(within(m).getByText("Done")).toBeTruthy();
    expect(within(m).getByText("You")).toBeTruthy();
  });

  it("table: changes, with who changed what", async () => {
    const m = await show({ lead: "Four changes.", type: "table", data: FX.changes });
    expect(within(m).getByRole("columnheader", { name: "Change" })).toBeTruthy();
    expect(within(m).getAllByText("changed by writer")).toHaveLength(3);
    expect(within(m).getByText("added by you")).toBeTruthy();
  });

  it("table: over 9 rows shows 8, and Show all opens the rest in the peek", async () => {
    const rows = Array.from({ length: 11 }, (_, i) => ({ ...FX.table.rows[1], id: `r${i}`, name: `Task ${i}` }));
    const m = await show({ lead: "Eleven.", type: "table", data: { of: "commitments", rows } });
    expect(within(m).getAllByRole("row")).toHaveLength(9);
    fireEvent.click(within(m).getByRole("button", { name: "Show all 11" }));
    expect(within(await screen.findByRole("dialog")).getByRole("button", { name: "Task 10" })).toBeTruthy();
  });

  it("chart: a bar per day, each with its value", async () => {
    const m = await show({ lead: "Busy days.", type: "chart", data: FX.chart });
    expect(within(m).getByRole("img").getAttribute("aria-label")).toBe("Changes per day: 1 Dec 1, 2 Dec 1, 3 Dec 2");
    expect(within(m).getByText("4 changes")).toBeTruthy();
  });

  it("chart: a quiet day between two is a 0 bar", async () => {
    const data = { unit: "changes", points: [{ day: "2026-11-30", n: 5 }, { day: "2026-12-01", n: 7 }, { day: "2026-12-03", n: 8 }] };
    const m = await show({ lead: "Quiet Wednesday.", type: "chart", data });
    expect(within(m).getByRole("img").getAttribute("aria-label")).toBe("Changes per day: 30 Nov 5, 1 Dec 7, 2 Dec 0, 3 Dec 8");
  });

  it("timeline: what happened, oldest first", async () => {
    const m = await show({ lead: "Two things.", type: "timeline", data: FX.timeline });
    const items = within(m).getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toContain("Drafted three posts");
    expect(items[1]).toContain("Opened the gateway PR");
  });

  it("diff: before and after, and why", async () => {
    const m = await show({ lead: "Mira's note changed.", type: "diff", data: FX.diff });
    expect(m.querySelector("del")!.textContent).toBe("Mira prints.");
    expect(m.querySelector("ins")!.textContent).toBe("Mira runs the print shop.");
    expect(within(m).getByText("Why: she took over the shop")).toBeTruthy();
  });

  it("group: commitments by owner, you among them", async () => {
    const m = await show({ lead: "By owner.", type: "group", data: FX.group });
    expect(within(m).getByText("Mira", { selector: "b", exact: false })).toBeTruthy();
    expect(within(m).getByText("You", { selector: "b", exact: false })).toBeTruthy();
    expect(within(m).getByRole("button", { name: "Book the venue" })).toBeTruthy();
  });

  it("progress: done of all, the states, and the next one", async () => {
    const m = await show({ lead: "Atlas: 1 of 3 done.", type: "progress", data: FX.progress });
    expect(within(m).getByRole("img", { name: "1 of 3 commitments done" })).toBeTruthy();
    expect(within(m).getByText("1 overdue")).toBeTruthy();
    expect(within(m).getByRole("button", { name: "Send the deck to Mira" })).toBeTruthy();
  });

  it("choice: the options are the answer; a pick asks again with that name", async () => {
    T.start.mockResolvedValue(working({ text: "Al Brandt" }));
    T.get.mockResolvedValue(working({ text: "Al Brandt" }));
    const m = await show({ lead: "Which Al?", type: "choice", data: FX.choice, text: "who is Al?" });
    fireEvent.click(within(m).getByRole("button", { name: "Al Brandt" }));
    expect(T.start).toHaveBeenCalledWith("Al Brandt", "chat", undefined);
    const pick = await screen.findByRole("button", { name: "Al Brandt", pressed: true });
    expect(pick).toBeTruthy();
    expect(screen.getByRole("button", { name: "Al Okafor" }).hasAttribute("disabled")).toBe(true);
  });

  it("none: what was searched and the closest names", async () => {
    const m = await show({ lead: "Nothing says so.", type: "none", data: FX.none });
    expect(within(m).getByText("Nothing in the ledger answers this.")).toBeTruthy();
    expect(within(m).getByText("Searched commitments, events, people, projects and rules.")).toBeTruthy();
    expect(within(m).getByRole("button", { name: "Mira" })).toBeTruthy();
  });

  it("text, and any type it does not know: the words only", async () => {
    const m = await show({ lead: "Mira posts by hand.", more: ["Nothing posts without\nher yes."], type: "agent", data: { name: "builder" } });
    expect(within(m).getByText((_, el) => el?.tagName === "P" && el.textContent === "Nothing posts without\nher yes.")).toBeTruthy();
    expect(m.querySelector(".card")).toBeNull();
    expect(within(m).getByRole("group").getAttribute("aria-label")).toBe("Text · no pick. Was it right?");
  });
});
