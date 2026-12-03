// @vitest-environment jsdom
// Analytics and Settings, with the engine's tools and token routes mocked.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Card, api, tokens } from "./api";
import { Analytics, bins } from "./pages/Analytics";
import { Settings } from "./pages/Settings";
import { isoLocal } from "./time";

vi.mock("./api", async (real) => ({
  ...(await real<typeof import("./api")>()),
  api: { pending: vi.fn(), changes: vi.fn(), reads: vi.fn() },
  tokens: { list: vi.fn(), add: vi.fn(), setRights: vi.fn(), revoke: vi.fn() },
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
  mtok.list.mockResolvedValue([
    { id: "writer", rights: ["read", "propose"], revoked: false, platform: "Paperclip", note: null, created_at: NOW - 5 * HOUR, tokens: [] },
    { id: "grok", rights: ["propose"], revoked: false, platform: "Grok", note: null, created_at: NOW - 5 * HOUR, tokens: [] },
  ]);
  mapi.pending.mockResolvedValue([card(NOW - HOUR, "grok")]);
  mapi.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [{ who: "writer", reads: 75 }],
    entries: [{ entry: "X voice", count: 18 }, { entry: "Ken", count: 8 }] });
  mapi.changes.mockImplementation(async (since, until) => until
    ? { since, changes: [{ entry: "X post format", kind: "preferences", change: "updated", who: "writer", by: "agent", at: isoLocal(NOW - 2 * HOUR) }] }
    : {
      since, changes: [],
      counts: { by_kind: { tasks: 11, preferences: 6 }, by_hour: { [hour(NOW - 3 * HOUR)]: 9, [hour(NOW - 2 * HOUR)]: 12 },
        by_who: { writer: 27, owner: 3, grok: 2 }, answers: { writer: { yes: 6, no: 1 }, grok: { yes: 1 } } },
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
    expect(screen.getByText(/By hour, from the day the ledger began/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Last 30 days" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(bar);
    expect(bar.getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByText("X post format")).toBeTruthy();         // that hour's changes, read with until
    expect(mapi.changes.mock.calls.some(([, until]) => !!until)).toBe(true);
    const rw = screen.getByRole("heading", { name: "Reads and writes by agent" }).closest("section")!;
    expect(within(rw).getByText("75 reads")).toBeTruthy();
    expect(within(rw).getByText("27 writes")).toBeTruthy();
    expect(within(rw).getByText("Write-only: reads nothing")).toBeTruthy();  // grok has no read right
    const cards = screen.getByRole("heading", { name: "Cards answered" }).closest("section")!;
    expect(within(cards).getByText("6 yes · 1 no")).toBeTruthy();
    expect(within(cards).getByText("1 yes · 0 no · 1 waiting")).toBeTruthy();
    expect(within(cards).getByText(/8 answered · 1 waiting/)).toBeTruthy();
    const kinds = screen.getByRole("heading", { name: "Changes by kind" }).closest("section")!;
    expect(within(kinds).getByText("Commitments")).toBeTruthy();
    expect(within(kinds).getByText("11")).toBeTruthy();
    const most = screen.getByRole("heading", { name: "Most read" }).closest("section")!;
    expect(within(most).getByText("X voice")).toBeTruthy();
    expect(within(most).getByText("18")).toBeTruthy();
  });

  it("says what will show when the ledger is empty", async () => {
    mapi.pending.mockResolvedValue([]);
    mapi.changes.mockResolvedValue({ since: isoLocal(NOW), changes: [], counts: { by_kind: {}, by_hour: {}, by_who: {}, answers: {} } });
    show(<Analytics />);
    expect(await screen.findByText("Nothing in the ledger yet.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Most read" })).toBeNull();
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
