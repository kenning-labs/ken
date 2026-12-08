// @vitest-environment jsdom
// The shell, Analytics and Settings, with the engine's tools and token routes mocked.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Card, api, logout, signInUrl, tokens } from "./api";
import { Analytics, bins } from "./pages/Analytics";
import { Settings } from "./pages/Settings";
import { Face, Toasts } from "./parts";
import { Shell, nav } from "./Shell";
import { prompt } from "./NextSteps";
import { isoLocal } from "./time";

vi.mock("./api", async (real) => ({
  ...(await real<typeof import("./api")>()),
  api: { pending: vi.fn(), changes: vi.fn(), reads: vi.fn() },
  tokens: { list: vi.fn(), add: vi.fn(), setRights: vi.fn(), revoke: vi.fn() },
  logout: vi.fn(),
}));
const mapi = vi.mocked(api);
const mtok = vi.mocked(tokens);

const NOW = Date.now();
const HOUR = 3_600_000;
const hour = (ms: number) => isoLocal(ms).slice(0, 13);
const card = (at: number, who: string): Card => ({
  card_id: `c${at}`, question: "Mira, a designer", kind: "people.mira", title: "New person", subject: "Mira", at: isoLocal(at), who,
  show: { question: "Add Mira?", yes: "Yes", no: "No", done: ["Added Mira", "Did not add Mira"] },
});

function show(page: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><MemoryRouter>{page}</MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.setItem("ken-next-steps", "1");   // seen: the first-open overlay is its own test
  mtok.list.mockResolvedValue([
    { id: "writer", rights: ["read", "propose"], revoked: false, platform: "Paperclip", created_at: NOW - 5 * HOUR, revoked_at: null, tokens: [] },
    { id: "grok", rights: ["propose"], revoked: false, platform: "Grok", created_at: NOW - 5 * HOUR, revoked_at: null, tokens: [] },
  ]);
  mapi.pending.mockResolvedValue([card(NOW - HOUR, "grok")]);
  mapi.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [{ who: "writer", reads: 75 }],
    entries: [{ entry: "x voice", kind: "preferences", key: "x voice", count: 18 }, { entry: "Ken", kind: null, key: "Ken", count: 8 }] });
  mapi.changes.mockImplementation(async (since, until) => until
    ? { since, changes: [
      { entry: "x post format", kind: "preferences", change: "updated", who: "writer", by: "agent", at: isoLocal(NOW - 2 * HOUR), card_id: "k1", now: "One post" },
      { entry: "x post format", kind: "preferences", change: "answered", who: "owner", by: "owner", at: isoLocal(NOW - 2 * HOUR), card_id: "k1", answer: "yes" },
    ] }
    : {
      since, changes: [],
      counts: { by_kind: { tasks: 11, preferences: 6 }, by_hour: { [hour(NOW - 3 * HOUR)]: 9, [hour(NOW - 2 * HOUR)]: 12 },
        by_who: { writer: 27, owner: 3, grok: 2 }, answers: { writer: { yes: 6, no: 1 }, grok: { yes: 1 } },
        answers_by_type: { fact: { yes: 5 }, change: { yes: 2, no: 1 }, conflict: { not_same: 1 } } },
    });
});
afterEach(cleanup);

describe("Analytics", () => {
  it("bins the changes by hour and the waiting cards beside them", () => {
    const lo = NOW - 3 * HOUR;
    const B = bins(new Date(lo).setMinutes(0, 0, 0), NOW, "hour", { [hour(lo)]: 9, [hour(NOW - 2 * HOUR)]: 12 }, [card(NOW - HOUR, "grok")]);
    expect(B.map((b) => [b.n, b.w])).toEqual([[9, 0], [12, 0], [0, 1], [0, 0]]);
  });

  it("draws every chart from the ledger's own counts", async () => {
    show(<Analytics />);
    const bar = await screen.findByRole("button", { name: /12 changes\. Shows them below/ });
    expect(screen.getByRole("button", { name: /9 changes\. Shows them below/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /0 changes, 1 waiting for you/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Last 36 hours" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(bar);
    expect(bar.getAttribute("aria-pressed")).toBe("true");
    const entry = await screen.findByRole("link", { name: "x post format" });   // that hour's changes, read with until
    expect(entry.getAttribute("href")).toBe("/ledger/rules/x%20post%20format");
    expect(mapi.changes.mock.calls.some(([, until]) => !!until)).toBe(true);
    const li = entry.closest("li")!;                                           // the yes is that write: one row
    expect(within(li).getByText(/Yes here/)).toBeTruthy();
    expect(screen.queryByText(/answered a card on/)).toBeNull();
    const rw = screen.getByRole("heading", { name: "Reads and writes by agent" }).closest("section")!;
    expect(within(rw).getByText("75 reads")).toBeTruthy();
    expect(within(rw).getByText("27 writes")).toBeTruthy();
    expect(within(rw).getByText("Write-only: reads nothing")).toBeTruthy();  // grok has no read right
    const cards = screen.getByRole("heading", { name: "Cards answered" }).closest("section")!;   // by card type
    expect(within(cards).getByRole("img", { name: "5 yes, 0 no, 1 waiting" })).toBeTruthy();       // new facts: Mira waits
    expect(within(cards).getByRole("img", { name: "2 yes, 1 no, 0 waiting" })).toBeTruthy();       // changes
    expect(within(cards).getByRole("img", { name: "1 yes, 0 no, 0 waiting" })).toBeTruthy();       // a conflict: settled
    expect(within(cards).getByText(/9 answered · 1 waiting/)).toBeTruthy();
    const kinds = screen.getByRole("heading", { name: "Changes by kind" }).closest("section")!;
    expect(within(kinds).getByRole("link", { name: "Commitments" }).getAttribute("href")).toBe("/ledger/commitments");
    expect(within(kinds).getByText("11")).toBeTruthy();
    const most = screen.getByRole("heading", { name: "Most read" }).closest("section")!;
    expect(within(most).getByRole("link", { name: "x voice" }).getAttribute("href")).toBe("/ledger/rules/x%20voice");
    expect(within(most).getByText("Ken").closest("a")).toBeNull();             // a name Ken does not hold: no link
    expect(within(most).getByText("18")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Last 30 days" }));
    expect(await screen.findByRole("heading", { name: "Changes by day" })).toBeTruthy();
  });

  it("says what will show when the range is empty", async () => {
    mapi.pending.mockResolvedValue([]);
    mapi.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [], entries: [] });
    mapi.changes.mockResolvedValue({ since: isoLocal(NOW), changes: [], counts: { by_kind: {}, by_hour: {}, by_who: {}, answers: {} } });
    show(<Analytics />);
    expect(await screen.findByText("No change in this range.", { selector: ".nobar" })).toBeTruthy();
    expect(await screen.findByText(/No card in this range/)).toBeTruthy();
    expect(screen.getByText("No agent asked for an entry by name in this range.")).toBeTruthy();
  });
});

describe("Settings", () => {
  it("keeps the theme and the faces in this browser", async () => {
    show(<Settings />);
    fireEvent.click(screen.getByRole("button", { name: "Dark" }));
    expect(localStorage.getItem("ken-theme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    expect(document.documentElement.dataset.theme).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "Initials" }));
    expect(localStorage.getItem("ken-faces")).toBe("off");
    expect(screen.getByRole("button", { name: "Initials" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(screen.getByText("writer")).toBeTruthy());   // the real agents in the preview
    fireEvent.click(screen.getByRole("button", { name: "Faces" }));
    expect(localStorage.getItem("ken-faces")).toBe("on");
    expect(screen.queryByText(/Account|Subscription|Team/)).toBeNull();     // Ken Cloud's, later
  });
});

describe("Shell", () => {
  it("lists each page with its icon, keeps Settings apart, and puts Next steps and Log out in the account menu", async () => {
    show(<Shell />);
    expect(await screen.findAllByText("1 open cards")).toHaveLength(2);   // read aloud, in the sidebar and the tab bar
    const side = within(screen.getByRole("navigation", { name: "Main" })).getAllByRole("link");
    expect(side.map((a) => a.getAttribute("href"))).toEqual(["/", "/ask", "/ledger", "/analytics", "/agents", "/settings"]);
    expect(within(side[0]!).getByText("1 open cards")).toBeTruthy();
    expect(side.every((a) => a.querySelector("svg.si"))).toBe(true);
    expect(side.at(-1)!.previousElementSibling!.className).toBe("sp");          // Settings at the foot, apart
    const tabs = within(screen.getByRole("navigation", { name: "Pages" })).getAllByRole("link");
    expect(tabs.map((a) => a.getAttribute("href"))).toEqual(["/", "/ask", "/ledger", "/agents"]);
    const tops = within(screen.getByRole("navigation", { name: "More" })).getAllByRole("link");
    expect(tops.map((a) => a.getAttribute("aria-label"))).toEqual(["Analytics", "Settings"]);
    fireEvent.keyDown(screen.getByRole("button", { name: /Your ledger/ }), { key: "Enter" });   // its visible text
    expect((await screen.findAllByRole("menuitem")).map((i) => i.textContent)).toEqual(["Next steps", "Log out"]);
    expect(screen.queryByRole("menuitemradio")).toBeNull();                      // the theme is in Settings only
  });

  it("links Account and billing above Log out only when the host gives the address", async () => {
    const meta = Object.assign(document.createElement("meta"), { name: "ken-account-url", content: "https://app.kenninglabs.com/account" });
    document.head.append(meta);
    try {
      show(<Shell />);
      fireEvent.keyDown(screen.getByRole("button", { name: /Your ledger/ }), { key: "Enter" });
      const items = await screen.findAllByRole("menuitem");
      expect(items.map((i) => i.textContent)).toEqual(["Next steps", "Account and billing", "Log out"]);
      expect(items[1]!.tagName).toBe("A");
      expect(items[1]!.getAttribute("href")).toBe("https://app.kenninglabs.com/account");
    } finally {
      meta.remove();
    }
  });

  it("shows the host's line on top only with its address and a text, in a slot drawn with the page", async () => {
    const get = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", get);
    const meta = Object.assign(document.createElement("meta"), { name: "ken-bar-url", content: "https://app.kenninglabs.com/api/bar" });
    try {
      show(<Shell />);                                                       // self-hosted: no slot, no request
      await screen.findAllByText("1 open cards");
      expect(document.querySelector(".bar")).toBeNull();
      expect(get).not.toHaveBeenCalled();
      cleanup();

      document.head.append(meta);
      get.mockResolvedValueOnce(new Response(JSON.stringify(
        { text: "6 days left in your free trial", link: "Pay", url: "https://app.kenninglabs.com/start?pay=1" })));
      show(<Shell />);
      expect(document.querySelector("main > .bar")).not.toBeNull();           // the slot, before the line arrives
      const pay = await screen.findByRole("link", { name: "Pay" });
      expect(pay.getAttribute("href")).toBe("https://app.kenninglabs.com/start?pay=1");
      expect(document.querySelector(".bar")!.textContent).toBe("6 days left in your free trial · Pay");
      expect(get).toHaveBeenCalledWith("https://app.kenninglabs.com/api/bar", { credentials: "same-origin", headers: { "x-ken-ui": "1" } });
      cleanup();

      show(<Shell />);                                                       // {}: the slot stays empty
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      await screen.findAllByText("1 open cards");
      expect(document.querySelector(".bar")!.textContent).toBe("");
    } finally {
      meta.remove();
      vi.unstubAllGlobals();
    }
  });

  it("logs out and goes to /login; a failed log out toasts and stays", async () => {
    const go = vi.spyOn(nav, "assign").mockImplementation(() => {});
    const out = vi.mocked(logout);
    const logOut = async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: /Your ledger/ }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Log out" }));
    };
    show(<><Shell /><Toasts /></>);
    out.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await logOut();
    expect(await screen.findByText("Log out did not work. Try again.")).toBeTruthy();
    expect(go).not.toHaveBeenCalled();
    out.mockResolvedValueOnce(undefined);
    await logOut();
    await waitFor(() => expect(go).toHaveBeenCalledWith("/login"));
    expect(out).toHaveBeenCalledTimes(2);
    go.mockRestore();
  });

  it("shows the next steps to a new person once; Skip and Esc close them, the menu opens them again", async () => {
    localStorage.removeItem("ken-next-steps");
    localStorage.setItem("ken-last-visit", String(NOW - HOUR));
    show(<Shell />);                                                                       // an owner from before: not shown
    await screen.findAllByText("1 open cards");
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    localStorage.removeItem("ken-last-visit");
    show(<Shell />);                                                                       // a new person
    const steps = await screen.findByRole("dialog", { name: "Next steps" });
    await waitFor(() => expect(document.activeElement).toBe(steps));                     // the overlay, not a button
    expect(within(steps).getByRole("heading", { name: "Paste this into your agent" })).toBeTruthy();
    fireEvent.keyDown(steps, { key: "ArrowRight" });
    expect(within(steps).getByRole("heading", { name: "Then it sets up your ledger" })).toBeTruthy();
    expect(within(steps).queryByRole("button", { name: "Copy prompt" })).toBeNull();     // the slide it left is hidden
    fireEvent.click(within(steps).getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    cleanup();
    show(<Shell />);                                                                       // the next open: not again
    await screen.findAllByText("1 open cards");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: /Your ledger/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Next steps" }));
    const again = await screen.findByRole("dialog", { name: "Next steps" });
    expect(within(again).getByRole("button", { name: "Copy prompt" })).toBeTruthy();       // from the first slide
    fireEvent.keyDown(again, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("gives one prompt to copy; slides 2 to 4 only tell, with no action of their own", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    localStorage.removeItem("ken-next-steps");
    localStorage.removeItem("ken-last-visit");
    show(<><Shell /><Toasts /></>);
    const steps = await screen.findByRole("dialog", { name: "Next steps" });
    const text = prompt(`${location.origin}/mcp`, false);                                  // self-hosted: this engine, another agent
    const shown = within(steps).getByRole("group", { name: "The prompt" });
    expect([...shown.children].map((l) => l.textContent)).toEqual(text.split("\n"));      // every line, the commands as code
    expect(shown.querySelectorAll("code")).toHaveLength(4);
    fireEvent.click(within(steps).getByRole("button", { name: "Copy prompt" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
    expect(await screen.findByText("Copied the prompt.")).toBeTruthy();
    expect(within(steps).getByRole("button", { name: "Copied" })).toBeTruthy();
    const copied = within(steps).getByRole("button", { name: "Copied" });
    copied.focus();
    fireEvent.keyDown(copied, { key: "ArrowRight" });                                   // the slide that hides held the focus:
    expect(document.activeElement).toBe(steps);                                         // it goes back to the overlay
    fireEvent.keyDown(steps, { key: "ArrowLeft" });
    const names = () => within(steps).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
    const dots = ["1: Paste this into your agent", "2: Then it sets up your ledger", "3: You decide", "4: Your first day"];
    expect(names()).toEqual(["Skip", "Copied", ...dots, "Next"]);                         // no Back on the first slide
    for (const [title, next] of [["Then it sets up your ledger", "Next"], ["You decide", "Next"], ["Your first day", "Done"]]) {
      fireEvent.click(within(steps).getByRole("button", { name: "Next" }));
      expect(within(steps).getByRole("heading", { name: title })).toBeTruthy();
      expect(names()).toEqual(["Skip", ...dots, "Back", next]);                           // navigation only
    }
    fireEvent.click(within(steps).getByRole("button", { name: "Back" }));
    expect(within(steps).getByRole("heading", { name: "You decide" })).toBeTruthy();
    fireEvent.keyDown(steps, { key: "ArrowRight" });
    fireEvent.click(within(steps).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("the prompt signs in by OAuth on a host; self-hosted, the token stays in KEN_TOKEN, out of the chat", () => {
    const cloud = prompt("https://api.example.com/mcp", true);
    expect(cloud).toContain("claude mcp add --transport http ken https://api.example.com/mcp`");
    expect(cloud).toContain("codex mcp add ken --url https://api.example.com/mcp");
    expect(cloud).toContain("OAuth");
    expect(cloud).not.toContain("KEN_TOKEN");
    const own = prompt("http://127.0.0.1:8765/mcp", false);
    expect(own).toContain("--header 'Authorization: Bearer ${KEN_TOKEN}'");
    expect(own).toContain('bearer_token_env_var = "KEN_TOKEN"');
    expect(own).toContain("Bearer ${env:KEN_TOKEN}");
    expect(own).toContain('"Plug in an agent"');
    expect(own).toContain("never ask me for the token");
    for (const text of [cloud, own]) {
      expect(text).not.toContain("<token>");
      expect(text).toContain("call `hydrate`");
      expect(text.split("\n").length).toBeLessThanOrEqual(10);
    }
  });

  it("on a host, the prompt gives the shared sign-in address, not the account's token address", async () => {
    const meta = Object.assign(document.createElement("meta"), { name: "ken-mcp-url", content: "https://api.example.com/u/u-abc123/mcp" });
    document.head.append(meta);
    try {
      expect(signInUrl()).toBe("https://api.example.com/mcp");
      localStorage.removeItem("ken-next-steps");
      localStorage.removeItem("ken-last-visit");
      show(<Shell />);
      const shown = within(within(await screen.findByRole("dialog", { name: "Next steps" })).getByRole("group", { name: "The prompt" }));
      const text = prompt("https://api.example.com/mcp", true);
      expect(shown.getByText(/^Connect yourself to Ken/).textContent).toBe(text.split("\n")[0]);
      expect(text).toContain("remote MCP server at https://api.example.com/mcp, with OAuth sign-in (no token)");
      expect(document.querySelector('[aria-label="The prompt"]')!.textContent).not.toContain("/u/u-abc123");
    } finally {
      meta.remove();
    }
    expect(signInUrl()).toBeUndefined();                                       // self-hosted: no sign-in, the token path
  });

  it("with reduced motion, shows the same four slides", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    localStorage.removeItem("ken-next-steps");
    localStorage.removeItem("ken-last-visit");
    show(<Shell />);
    const steps = await screen.findByRole("dialog", { name: "Next steps" });
    expect([...steps.querySelectorAll("h3")].map((h) => h.textContent))
      .toEqual(["Paste this into your agent", "Then it sets up your ledger", "You decide", "Your first day"]);
    expect(steps.querySelectorAll(".nsm")).toHaveLength(3);                                // each picture, drawn still
    vi.unstubAllGlobals();
  });

  it("badges an agent's face with its platform from one tokens query, and no name without a token", async () => {
    const faces = (
      <>
        <Face actor={{ key: "writer", kind: "agent", name: "writer" }} />
        <Face actor={{ key: "grok", kind: "agent", name: "grok" }} size={20} />
        <Face actor={{ key: "nightly", kind: "agent", name: "nightly" }} />
        <Face actor={{ key: "ken", kind: "ken", name: "Ken" }} />
      </>
    );
    show(<Routes><Route element={<Shell />}><Route index element={faces} /></Route></Routes>);
    await waitFor(() => expect(document.querySelectorAll("main .fc .rb")).toHaveLength(2));   // writer and grok
    expect(document.querySelectorAll("main .fc")[2]!.querySelector(".rb")).toBeNull();        // a config agent
    expect(mtok.list).toHaveBeenCalledTimes(1);
  });
});
