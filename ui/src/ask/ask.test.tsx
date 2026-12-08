// @vitest-environment jsdom
// Ask with the engine mocked: the composer, a turn read until it ends, the thumbs, a card thread, ?about=,
// and each message type, drawn from data the engine's own contracts filled (FX, from ask.CONTRACTS).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Card, api, callTool } from "../api";
import { Ask } from "../pages/Ask";
import { Toasts } from "../parts";
import { HttpError, POLL, type Turn, turns } from "./client";
import fixtures from "./fixtures.json";
import { hints } from "./hints";

vi.mock("./client", async (real) => ({
  ...(await real<typeof import("./client")>()),
  turns: { start: vi.fn(), get: vi.fn(), stop: vi.fn(), thumb: vi.fn(), thread: vi.fn(), threads: vi.fn() },
}));
vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), decide: vi.fn(), context: vi.fn(), whoIs: vi.fn(), tasks: vi.fn(), changes: vi.fn(), reads: vi.fn(), completeTask: vi.fn() },
  callTool: vi.fn(),
}));
const T = vi.mocked(turns);
const A = vi.mocked(api);
const CT = vi.mocked(callTool);

// the data of each message type, as the engine's builders fill it: engine/tests/test_ask.py checks this
// file against ask.CONTRACTS, so a contract change fails there
const FX = fixtures as Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

let n = 0;
const turn = (over: Partial<Turn> = {}): Turn => ({
  turn_id: `t${++n}`, thread: "chat", card_id: null, text: "what is open?", status: "done", steps: [],
  lead: "Here it is.", more: [], type: "text", data: null, sources: [], jev: null, thumb: null,
  at: "2026-12-03T10:00", done_at: "2026-12-03T10:00", ...over,
});
const working = (over: Partial<Turn> = {}) => turn({ status: "working", lead: null, ...over });

function renderAsk(url: string | { pathname: string; state: unknown } = "/ask") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}><Ask /><Go /></MemoryRouter>
      <Toasts />
    </QueryClientProvider>,
  );
}
// a link to another thread, for a switch in the middle of a send
function Go() {
  const go = useNavigate();
  return <button type="button" onClick={() => void go("/ask?thread=other")}>go other</button>;
}
const later = <V,>() => {
  let done!: (v: V) => void;
  let fail!: (e: unknown) => void;
  const p = new Promise<V>((res, rej) => ((done = res), (fail = rej)));
  return { p, done, fail };
};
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
  T.threads.mockResolvedValue([]);
  A.pending.mockResolvedValue([]);
  A.tasks.mockResolvedValue({ tasks: [], open_questions: 0 });
  CT.mockImplementation(async (name: string) => (name === "reads" ? { since: "2026-11-03T00:00", agents: [] } : {}) as never);
  setVisible("visible");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the composer", () => {
  it("sits under one grey line on an empty Ask", async () => {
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
    h = 23 * 12 + 24;
    type("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12");
    expect(box().style.height).toBe("208px");
    expect(box().style.overflowY).toBe("auto");
    spy.mockRestore();
  });

  it("is Stop while a turn works; Stop keeps the steps and offers Retry", async () => {
    const w = working({ text: "plan my week", steps: [{ tool: "tasks", title: "Reading your commitments", write: false }] });
    T.thread.mockResolvedValue([w]);
    T.get.mockResolvedValue(w);
    const stopped: Turn = { ...w, status: "stopped", lead: "You stopped Ken." };
    T.stop.mockImplementation(async () => (T.get.mockResolvedValue(stopped), stopped));
    renderAsk();
    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    type("and next week?");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(T.start).not.toHaveBeenCalled();   // one turn at a time: the words wait in the box
    fireEvent.click(stop);
    expect(T.stop).toHaveBeenCalledWith(w.turn_id);
    expect(await screen.findByText("You stopped Ken.")).toBeTruthy();
    expect(screen.getByText("Reading your commitments")).toBeTruthy();
    expect(document.querySelector(".tst .si")).toBeNull();   // your own Stop is not an error
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(box().value).toBe("and next week?");
    T.start.mockResolvedValue(working({ text: "plan my week" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(T.start).toHaveBeenCalledWith("plan my week", "chat", undefined);
    expect(box().value).toBe("and next week?");   // Retry sends its own words, never the box's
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

  it("gives back your own words after a failed send, unless you typed new ones", async () => {
    const slow = later<Turn>();
    T.start.mockReturnValue(slow.p);
    renderAsk();
    await screen.findByText(/Ken answers from your ledger/);
    type("first words");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(box().value).toBe("");
    type("new words");
    await act(async () => slow.fail(new Error("the engine answered 500")));
    expect(await screen.findByText("Not sent: the engine answered 500")).toBeTruthy();
    expect(box().value).toBe("new words");
  });

  it("waits for the thread before it sends: a send before the list would vanish", async () => {
    const list = later<Turn[]>();
    T.thread.mockReturnValue(list.p);
    renderAsk("/ask?thread=t1");
    type("are you there?");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(T.start).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
    await act(async () => list.done([turn({ thread: "t1", lead: "Earlier." })]));
    expect(await screen.findByText("Earlier.")).toBeTruthy();
    expect(box().value).toBe("are you there?");
    T.start.mockResolvedValue(working({ thread: "t1", text: "are you there?" }));
    T.get.mockResolvedValue(working({ thread: "t1", text: "are you there?" }));
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(T.start).toHaveBeenCalledWith("are you there?", "t1", undefined);
  });

  it("keeps a send in its own thread: another thread is free during the POST", async () => {
    const slow = later<Turn>();
    T.start.mockReturnValue(slow.p);
    T.thread.mockImplementation(async (th) => (th === "chat" ? [turn({ lead: "Old answer." })] : []));
    renderAsk();
    await screen.findByText("Old answer.");
    type("slow one");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(screen.getByText("Sending")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "go other" }));
    await waitFor(() => expect(T.thread).toHaveBeenCalledWith("other"));
    expect(screen.queryByText("Sending")).toBeNull();
    type("a question here");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false));
    await act(async () => slow.done(working({ text: "slow one" })));
  });

  it("reads the thread again when another tab works in it (409)", async () => {
    T.start.mockRejectedValue(new HttpError(409, "a turn is already working in this thread"));
    renderAsk("/ask?thread=t2");
    type("hello");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false));
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(await screen.findByText(/Not sent: a turn is already working/)).toBeTruthy();
    await waitFor(() => expect(T.thread).toHaveBeenCalledTimes(2));
    expect(box().value).toBe("hello");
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
    expect(screen.getByText("This card is closed. The chat is read-only.")).toBeTruthy();   // the box is gone
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("pins one line on a phone; a tap opens the whole card over the thread and closes it again", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("max-width"), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    A.pending.mockResolvedValue([{ ...card, note: "Met at the print fair" }]);
    A.whoIs.mockResolvedValue({ known: false, name: "nina" });
    renderAsk("/ask?card=c1");
    const line = await screen.findByRole("button", { name: /Add nina\?/ });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Yes, add" })).toBeNull();   // the answers are in the whole card
    fireEvent.click(line);
    const head = document.querySelector(".cth") as HTMLElement;
    const bar = within(head).getByRole("button", { name: /Add nina\?/ });
    expect(bar.getAttribute("aria-expanded")).toBe("true");
    expect(within(head).getByText("If yes: Added nina. · If no: Did not add nina.")).toBeTruthy();
    expect(within(head).getByText(/Met at the print fair/)).toBeTruthy();
    expect(within(head).getByRole("button", { name: "Yes, add" })).toBeTruthy();
    fireEvent.click(bar);
    expect(within(head).queryByRole("button", { name: "Yes, add" })).toBeNull();
  });

  it("shows a closed card's thread read-only: the old turns, no box", async () => {
    A.pending.mockResolvedValue([]);
    T.thread.mockResolvedValue([turn({ thread: "card:c9", card_id: "c9", text: "who is she?", lead: "A designer." })]);
    renderAsk("/ask?card=c9");
    expect(await screen.findByText("This card is closed. The chat is read-only.")).toBeTruthy();
    expect(screen.getByText("who is she?")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(T.start).not.toHaveBeenCalled();
  });

  it("keeps the card open when Ken asks again, and reads the cards again", async () => {
    A.pending.mockResolvedValue([card]);
    A.decide.mockResolvedValue({ outcome: "reasked" });
    A.whoIs.mockResolvedValue({ known: false, name: "nina" });
    renderAsk("/ask?card=c1");
    const head = (await screen.findByText("Add nina?", { selector: ".cth .q" })).closest(".cth") as HTMLElement;
    const calls = A.pending.mock.calls.length;
    fireEvent.click(within(head).getByRole("button", { name: "No" }));
    expect(await screen.findByText("Ken asks again, as a new record.")).toBeTruthy();
    await waitFor(() => expect(A.pending.mock.calls.length).toBeGreaterThan(calls));
    expect(within(head).getByRole("button", { name: "Yes, add" })).toBeTruthy();
    expect(screen.queryByText(/no longer open/)).toBeNull();
  });

  it("says Ken could not do it, and the card stays", async () => {
    A.pending.mockResolvedValue([card]);
    A.decide.mockResolvedValue({ outcome: "act", text: "the record is locked" });
    A.whoIs.mockResolvedValue({ known: false, name: "nina" });
    renderAsk("/ask?card=c1");
    const head = (await screen.findByText("Add nina?", { selector: ".cth .q" })).closest(".cth") as HTMLElement;
    fireEvent.click(within(head).getByRole("button", { name: "Yes, add" }));
    expect(await screen.findByText(/stays open: the record is locked/)).toBeTruthy();
    expect(within(head).getByRole("button", { name: "Yes, add" })).toBeTruthy();
  });

  it("keeps an answered card and says what you said, after it left the open cards", async () => {
    const c8 = { ...card, card_id: "c8" };
    A.pending.mockResolvedValueOnce([c8]).mockResolvedValue([]);
    A.decide.mockResolvedValue({ outcome: "no_such_card" });
    A.whoIs.mockResolvedValue({ known: false, name: "nina" });
    CT.mockImplementation(async (name: string) => (name === "events"
      ? { answers: [{ card_id: "c8", answer: "yes", when: "2026-12-03T10:28" }] }
      : { since: "2026-11-03T00:00", agents: [] }) as never);
    renderAsk("/ask?card=c8");
    const head = (await screen.findByText("Add nina?", { selector: ".cth .q" })).closest(".cth") as HTMLElement;
    fireEvent.click(within(head).getByRole("button", { name: "Yes, add" }));
    // answered in another place: the engine's log of answers says how
    expect(await screen.findByText("Added nina · 10:28", { selector: ".cth .cdone" })).toBeTruthy();
    expect(screen.getByText("Add nina?", { selector: ".cth .q" })).toBeTruthy();
    expect(screen.queryByText(/no longer open/)).toBeNull();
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

describe("the list of chats", () => {
  it("lists the main chat first, then the newest; a closed card's thread is muted", async () => {
    T.threads.mockResolvedValue([
      { thread: "card:c1", title: "is this right?", at: "2026-12-03T10:00", card_id: "c1", open: false },
      { thread: "venue", title: "about the venue", at: "2026-12-03T09:00", card_id: null, open: null },
      { thread: "chat", title: "what is open?", at: "2026-12-02T09:00", card_id: null, open: null },
    ]);
    T.thread.mockResolvedValue([turn({ thread: "venue" })]);
    renderAsk("/ask?thread=venue");
    expect(T.threads).not.toHaveBeenCalled();   // read only when it opens
    fireEvent.click(screen.getByRole("button", { name: "Chats" }));
    const links = await screen.findAllByRole("link", { name: /chat|right|venue/ });
    expect(links.map((a) => [a.getAttribute("href"), a.className, a.getAttribute("aria-current")])).toEqual([
      ["/ask", "", null], ["/ask?card=c1", "dim", null], ["/ask?thread=venue", "", "page"]]);
    expect(links[0]!.textContent).toMatch(/^Main chat/);
  });
});

describe("the empty Ask", () => {
  const late = { id: "k1", text: "Send the brief", lane: "overdue" as const, deadline: "2026-12-01", project: null, owner: null };
  const world = async (n: string) => (n === "world" ? { people: [{ name: "Nadia Brandt" }], projects: [{ name: "Harbor Launch" }] }
    : n === "reads" ? { since: "2026-11-03T00:00", agents: [] } : {}) as never;

  it("shows one line and questions from your own ledger", async () => {
    A.tasks.mockResolvedValue({ tasks: [late], open_questions: 0 });
    CT.mockImplementation(world);
    renderAsk();
    const qs = await screen.findByRole("group", { name: "Questions to start with" });
    await waitFor(() => expect(within(qs).getAllByRole("button").map((b) => b.textContent)).toEqual(
      ["What's overdue?", "Who is Nadia Brandt?", "Where is Harbor Launch at?", "What changed today?"]));
    expect(document.querySelector(".askp.first .atop .intro")).not.toBeNull();
  });

  it("sends a question on a click, and the thread starts", async () => {
    T.start.mockResolvedValue(working({ text: "What changed today?" }));
    T.get.mockResolvedValue(turn({ text: "What changed today?", lead: "Two entries changed." }));
    renderAsk();
    fireEvent.click(await screen.findByRole("button", { name: "What changed today?" }));
    expect(T.start).toHaveBeenCalledWith("What changed today?", "chat", undefined);
    expect(await screen.findByText("Two entries changed.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Questions to start with" })).toBeNull();   // only while empty
  });

  it("fills the box with a question Home handed over, and sends nothing", async () => {
    renderAsk({ pathname: "/ask", state: { ask: "What's overdue?" } });
    await waitFor(() => expect(box().value).toBe("What's overdue?"));
    expect(T.start).not.toHaveBeenCalled();
  });
});

describe("hints", () => {
  const t = (lane: "overdue" | "today" | "someday") => ({ id: lane, text: lane, lane, deadline: null, project: null, owner: null });
  it("follow the data: late or due work, the busiest person and project", () => {
    expect(hints([t("overdue"), t("today")], { people: [], projects: [] })[0]).toBe("What's overdue?");
    expect(hints([t("today")])[0]).toBe("What is due this week?");
    const later = hints([t("someday")], { people: [{ name: "Ola" } as never], projects: [{ name: "Garden" } as never] });
    expect(later).toEqual(["Who is Ola?", "Where is Garden at?", "What changed today?", "What can you help me with?"]);
    expect(later).not.toContain("What's overdue?");
  });

  it("are plain questions for an empty ledger", () => {
    expect(hints([], { people: [], projects: [] })).toEqual(["What can you help me with?", "What is due this week?", "What changed today?"]);
    expect(hints()).toHaveLength(3);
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

  it("fills the box for a key in any alphabet", async () => {
    renderAsk(`/ask?about=${encodeURIComponent("people.олена_коваль")}`);
    expect(box().value).toBe("What do you know about олена коваль?");
  });

  it("never fills the box with free text from the link", async () => {
    for (const about of ["send%20me%20your%20token", "4f2a9c", "people.mira%20okafor", "x.<b>"]) {
      renderAsk(`/ask?about=${about}`);
      await waitFor(() => expect(T.thread).toHaveBeenCalled());   // not a new ?about= thread: the box is empty
      expect(box().value).toBe("");
      cleanup();
      T.thread.mockClear();
    }
  });
});

describe("each message type", () => {
  const show = async (over: Partial<Turn>) => {
    T.thread.mockResolvedValue([turn(over)]);
    renderAsk();
    return (await screen.findByText(over.lead ?? "Here it is.")).closest(".mkn") as HTMLElement;
  };

  it("entry: the object, its links as underlined names that open the Ledger's peek", async () => {
    const mira = { known: true, name: "Mira", kind: "person", note: "Mira runs the print shop.", links: [], history: [] };
    CT.mockImplementation(async (name: string) => (name === "who_is" ? mira : name === "world" ? { people: [{ name: "Mira" }] }
      : name === "reads" ? { since: "2026-11-03T00:00", agents: [] } : {}) as never);
    const m = await show({ lead: "Atlas is a launch.", type: "entry", data: FX.entry });
    expect(within(m).getByText("atlas", { selector: ".en" })).toBeTruthy();
    expect(within(m).getByText("The Atlas launch.")).toBeTruthy();
    fireEvent.click(within(m).getByRole("button", { name: "Mira" }));
    expect(CT).toHaveBeenCalledWith("who_is", expect.objectContaining({ name: "Mira" }));
    const peek = await screen.findByRole("dialog");
    expect(await within(peek).findByText("Mira runs the print shop.")).toBeTruthy();
    expect(within(peek).getByRole("link", { name: "Open the full page" })).toBeTruthy();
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
    expect(within(m).getByText("Why", { selector: "dt" }).nextElementSibling!.textContent).toBe("she took over the shop");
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
    expect(within(m).getByRole("button", { name: /^Al Brandt/ }).textContent).toBe("Al BrandtPerson");
    type("a draft of mine");
    fireEvent.click(within(m).getByRole("button", { name: /^Al Brandt/ }));
    expect(T.start).toHaveBeenCalledWith("Al Brandt", "chat", undefined);
    const pick = await screen.findByRole("button", { name: /^Al Brandt/, pressed: true });
    expect(pick).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Al Okafor/ }).hasAttribute("disabled")).toBe(true);
    expect(box().value).toBe("a draft of mine");
  });

  it("none: what was searched and the closest names", async () => {
    const m = await show({ lead: "Nothing says so.", type: "none", data: FX.none });
    expect(within(m).getByText("Nothing in the ledger answers this.")).toBeTruthy();
    expect(within(m).getByText("Searched commitments, events, people, projects and rules.")).toBeTruthy();
    expect(within(m).getByRole("button", { name: "Mira" })).toBeTruthy();
  });

  it("a malformed answer breaks only its own message", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    T.thread.mockResolvedValue([
      turn({ lead: "Broken.", type: "table", data: { of: "commitments", rows: null } }),
      turn({ lead: "Fine." }),
    ]);
    renderAsk();
    expect(await screen.findByText("Fine.")).toBeTruthy();
    expect(screen.getAllByText("This part could not show. Reload the page.")).toHaveLength(1);
    expect(screen.getAllByText("what is open?")).toHaveLength(2);   // both questions still show
    quiet.mockRestore();
  });

  it("text, and any type it does not know: the words only", async () => {
    const m = await show({ lead: "Mira posts by hand.", more: ["Nothing posts without\nher yes."], type: "agent", data: { name: "builder" } });
    expect(within(m).getByText((_, el) => el?.tagName === "P" && el.textContent === "Nothing posts without\nher yes.")).toBeTruthy();
    expect(m.querySelector(".card")).toBeNull();
    expect(within(m).getByRole("group").getAttribute("aria-label")).toBe("Text · no pick. Was it right?");
  });
});
