// @vitest-environment jsdom
// The shell, Analytics and Settings, with the engine's tools and token routes mocked.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Card, type Change, api, logout, signInUrl, tokens } from "./api";
import { Analytics } from "./pages/Analytics";
import { ledger } from "./ledger/data";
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
vi.mock("./ledger/data", async (real) => {
  const r = await real<typeof import("./ledger/data")>();
  return { ...r, ledger: { ...r.ledger, world: vi.fn(), tasks: vi.fn() } };
});
const mapi = vi.mocked(api);
const mled = vi.mocked(ledger);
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
  const short = (more: Partial<Change>[]) => ({
    since: "2000-01-01T00:00", changes: more as Change[],
    counts: { by_kind: {}, by_hour: { [hour(NOW - 2 * HOUR)]: 2 } },
  });
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { constructor(private f: (e: { contentRect: { width: number } }[]) => void) {}
      observe() { this.f([{ contentRect: { width: 1200 } }]); } disconnect() {} });
    mled.world.mockResolvedValue({ projects: [], people: [], assets: [], preferences: [], decisions: [], counts: { people: 4, preferences: 6 } } as never);
    mled.tasks.mockResolvedValue({ tasks: [{ id: "t1" }, { id: "t2" }] } as never);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("draws a lane for each agent and you, from one list of changes, and says it in one sentence", async () => {
    mapi.changes.mockResolvedValue(short([
      { entry: "x post format", kind: "preferences", change: "updated", who: "writer", by: "agent", at: isoLocal(NOW - 2 * HOUR), card_id: "k1", now: "One post" },
      { entry: "x post format", kind: "preferences", change: "answered", who: "owner", by: "owner", at: isoLocal(NOW - 2 * HOUR + 60_000), card_id: "k1", answer: "yes", raised_by: "writer" },
      { entry: "post length", kind: "preferences", change: "answered", who: "owner", by: "owner", at: isoLocal(NOW - 90 * 60_000), card_id: "k2", answer: "no", raised_by: "writer" },
    ]));
    show(<Analytics />);
    const lede = await screen.findByText(/your agents made/);
    expect(lede.textContent).toMatch(/your agents made 3 changes, and the ledger holds 12 entries\. You answered 2; 1 waits for you\.$/);
    expect(screen.getByRole("link", { name: "writer" }).getAttribute("href")).toBe("/agents/writer");
    expect(await screen.findByText("75 reads")).toBeTruthy();
    expect(screen.getByText("reads nothing")).toBeTruthy();                      // grok has no read right
    const mark = screen.getByRole("button", { name: /writer updated x post format · you said yes at/ });
    expect(screen.getByRole("button", { name: /grok proposed Mira · waits for you/ }).className).toContain("wait");
    expect(screen.getByRole("button", { name: /writer proposed post length · you said no/ }).className).toContain("no");
    fireEvent.click(mark);
    const picked = within(screen.getByRole("region", { name: "The picked changes" }));
    expect(picked.getByRole("link", { name: "x post format" }).getAttribute("href")).toBe("/ledger/rules/x%20post%20format");
    const what = screen.getByRole("heading", { name: /What's in the ledger/ }).closest("section")!;
    expect(within(what).getByRole("link", { name: "Rules" }).getAttribute("href")).toBe("/ledger/rules");
    expect(within(what).getByText("6")).toBeTruthy();
    const most = screen.getByRole("heading", { name: /Most read by agents/ }).closest("section")!;
    expect(within(most).getByRole("link", { name: "x voice" }).getAttribute("href")).toBe("/ledger/rules/x%20voice");
    expect(within(most).getByText("Ken").closest("a")).toBeNull();             // a name Ken does not hold: no link
    fireEvent.click(screen.getByRole("button", { name: "Tables" }));
    expect(screen.getAllByRole("row").some((r) => /writer.*proposed post length.*you said no/.test(r.textContent ?? ""))).toBe(true);
  });

  it("shows a long ledger as one column a day, from the counts by agent and day of the one read", async () => {
    const day = (ago: number) => isoLocal(NOW - ago * 86_400_000).slice(0, 10);
    const cells = Object.fromEntries([0, 2, 6, 9].map((ago) => [day(ago), { by_who: { writer: 3 }, answers: { writer: { yes: 2, no: 1 } } }]));
    mapi.changes.mockResolvedValue({ since: "2000-01-01T00:00", changes: [],
      counts: { by_kind: {}, by_hour: { [hour(NOW - 10 * 86_400_000)]: 1 }, by_day: cells } });
    show(<Analytics />);
    expect(await screen.findByText("One column a day")).toBeTruthy();
    expect(screen.getByRole("button", { name: "All · 11 days" })).toBeTruthy();       // 10 days ago is the 11th day
    expect(screen.getByRole("button", { name: "7 days" }).getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findAllByRole("button", { name: /writer: 3 in the ledger, 1 no/ })).toHaveLength(3);   // 9 days ago: not in 7
    fireEvent.click(screen.getByRole("button", { name: "All · 11 days" }));
    expect(screen.getAllByRole("button", { name: /writer: 3 in the ledger, 1 no/ })).toHaveLength(4);
    expect(mapi.changes).toHaveBeenCalledTimes(1);                                     // one read, not one for each day
  });

  it("says what will show when the ledger has no changes yet", async () => {
    mapi.pending.mockResolvedValue([]);
    mapi.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [], entries: [] });
    mapi.changes.mockResolvedValue({ since: isoLocal(NOW), changes: [], counts: { by_kind: {}, by_hour: {} } });
    show(<Analytics />);
    expect(await screen.findByText(/The ledger has no changes yet\./)).toBeTruthy();
    expect(screen.getByText("No changes yet")).toBeTruthy();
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
    const sw = screen.getByRole("button", { name: "Show faces" });         // an ink switch
    expect(sw.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(sw);
    expect(localStorage.getItem("ken-faces")).toBe("off");
    expect(sw.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText(/^Initials\. Saved in this browser\./)).toBeTruthy();
    await waitFor(() => expect(screen.getByText("writer")).toBeTruthy());   // the real agents in the preview
    fireEvent.click(sw);
    expect(localStorage.getItem("ken-faces")).toBe("on");
    expect(screen.queryByText(/Account|Subscription|Team/)).toBeNull();     // Ken Cloud's, later
  });
});

describe("Shell", () => {
  it("lists each page with its icon, keeps Settings apart, and puts Next steps and Log out in the account menu", async () => {
    show(<Shell />);
    expect(await screen.findAllByText("1 open cards")).toHaveLength(2);   // read aloud, in the sidebar and the tab bar
    const side = within(screen.getByRole("navigation", { name: "Main" })).getAllByRole("link");
    expect(side.map((a) => a.getAttribute("href"))).toEqual(["/", "/ask", "/ledger", "/analytics", "/agents", "/office", "/settings"]);
    expect(within(side[0]!).getByText("1 open cards")).toBeTruthy();
    expect(side.every((a) => a.querySelector("svg.si"))).toBe(true);
    expect(side.at(-1)!.previousElementSibling!.className).toBe("sp");          // Settings at the foot, apart
    const tabs = within(screen.getByRole("navigation", { name: "Pages" })).getAllByRole("link");
    expect(tabs.map((a) => a.getAttribute("href"))).toEqual(["/", "/ask", "/ledger", "/agents"]);
    const tops = within(screen.getByRole("navigation", { name: "More" })).getAllByRole("link");
    expect(tops.map((a) => a.getAttribute("aria-label"))).toEqual(["Analytics", "Office", "Settings"]);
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
