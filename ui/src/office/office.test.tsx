// @vitest-environment jsdom
// The Office page with the 3D scene and the engine mocked: a name opens its agent's panel on /office, and the panel's
// Give form gives that agent a commitment.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Principal, api, tokens } from "../api";
import { Office } from "../pages/Office";
import { isoLocal } from "../time";

vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), changes: vi.fn(), reads: vi.fn(), tasks: vi.fn(), addTask: vi.fn() },
  tokens: { list: vi.fn() },
}));
const room = vi.hoisted(() => ({ gave: vi.fn(), zoomBy: vi.fn() }));
vi.mock("./scene", () => ({
  ART: "/office/",
  mount: () => Promise.resolve({ set: () => {}, zoomBy: room.zoomBy, fit: () => {}, select: () => {}, answered: () => {}, gave: room.gave, dispose: () => {} }),
}));
const mapi = vi.mocked(api);
const NOW = Date.now();
const agent = (id: string): Principal => ({
  id, rights: ["read", "propose"], revoked: false, platform: "Claude Code", created_at: NOW - 86_400_000, revoked_at: null,
  tokens: [{ id: "t1", revoked: false, last_used_at: NOW - 2 * 60_000 }],
});

function Where() {
  const l = useLocation();
  return <output data-testid="at">{l.pathname + l.search}</output>;
}
function show(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/office" element={<><Office /><Where /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({
    spots: [{ id: "creator", kind: "creator" }, { id: "desk1", kind: "desk" }],
  })))));
  vi.mocked(tokens.list).mockResolvedValue([agent("writer")]);
  mapi.pending.mockResolvedValue([]);
  mapi.tasks.mockResolvedValue({ tasks: [], open_questions: 0 });
  mapi.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [] });
  mapi.changes.mockResolvedValue({ since: isoLocal(NOW), changes: [], counts: { by_kind: {}, by_who: {}, answers: {} } });
  mapi.addTask.mockResolvedValue({ outcome: "task", task_id: "t9", text: "" } as Awaited<ReturnType<typeof api.addTask>>);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Office", () => {
  it("opens an agent's panel from its name and stays on the Office", async () => {
    show("/office");
    fireEvent.click(await screen.findByRole("button", { name: "writer: working" }));
    expect(await screen.findByRole("heading", { name: "writer" })).toBeTruthy();
    expect(screen.getByTestId("at").textContent).toBe("/office?p=writer");
    expect(screen.getByRole("link", { name: "Open the full page" }).getAttribute("href")).toBe("/agents/writer");
  });

  it("gives the agent a commitment from its panel", async () => {
    show("/office?p=writer");
    fireEvent.change(await screen.findByRole("combobox", { name: "Give writer a commitment" }), { target: { value: "Post the launch thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Assign" }));
    await waitFor(() => expect(mapi.addTask).toHaveBeenCalledWith("Post the launch thread", "", "principal:writer"));
    expect(await screen.findByText("Given to writer. It sees it at its next call.")).toBeTruthy();
    expect(room.gave).toHaveBeenCalledWith("writer");   // the paper plane
  });

  it("opens by key, closes with Esc, zooms with +, and keeps the sound choice", async () => {
    show("/office");
    const speaker = await screen.findByRole("button", { name: "Sounds" });
    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() => expect(screen.getByTestId("at").textContent).toBe("/office?p=writer"));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("at").textContent).toBe("/office"));
    fireEvent.keyDown(window, { key: "+" });
    expect(room.zoomBy).toHaveBeenCalledWith(1.25);
    expect(speaker.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(speaker);
    expect(speaker.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("ken-office-sound")).toBe("1");
  });
});
