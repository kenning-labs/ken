// @vitest-environment jsdom
// Agents, an agent's page, Revoke and Plug in, with the engine's tools and token routes mocked.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Principal, api, tokens } from "../api";
import { AgentPage, Agents } from "../pages/Agents";
import { PlugIn } from "../pages/PlugIn";
import { Toasts } from "../parts";
import { isoLocal } from "../time";
import { rightsLine, toggle } from "./rights";

vi.mock("../api", async (real) => ({
  ...(await real<typeof import("../api")>()),
  api: { pending: vi.fn(), changes: vi.fn(), reads: vi.fn() },
  tokens: { list: vi.fn(), add: vi.fn(), setRights: vi.fn(), revoke: vi.fn() },
}));
const mapi = vi.mocked(api);
const mtok = vi.mocked(tokens);

const NOW = Date.now();
const TOKEN = "kt_••••";     // a placeholder: the real one is 43 random characters
const agent = (id: string, more: Partial<Principal> = {}): Principal => ({
  id, rights: ["read", "propose"], revoked: false, platform: "Claude Code", note: null, created_at: NOW - 86_400_000,
  tokens: [{ id: "ab12cd34", revoked: false, last_used_at: NOW - 4 * 60_000 }], ...more,
});

function show(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/agents" element={<Agents />} />
          <Route path="/agents/new" element={<PlugIn />} />
          <Route path="/agents/:name" element={<AgentPage />} />
        </Routes>
        <Toasts />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mapi.pending.mockResolvedValue([]);
  mapi.reads.mockResolvedValue({ since: isoLocal(NOW), agents: [{ who: "writer", reads: 14 }] });
  mapi.changes.mockResolvedValue({
    since: isoLocal(NOW),
    changes: [
      { entry: "X post format", kind: "preferences", change: "updated", who: "writer", by: "agent", at: isoLocal(NOW - 3_600_000), card_id: "k1" },
      { entry: "Mira Okafor", kind: "people", change: "answered", who: "owner", by: "owner", at: isoLocal(NOW - 1_800_000), answer: "no", raised_by: "writer" },
      { entry: "Ken GTM", kind: "projects", change: "updated", who: "builder", by: "agent", at: isoLocal(NOW - 600_000) },
    ],
    counts: { by_kind: { preferences: 1, people: 1, projects: 1 }, by_who: { writer: 1, owner: 1, builder: 1 }, answers: { writer: { yes: 1, no: 1 } } },
  });
});
afterEach(cleanup);

describe("rights", () => {
  it("flips one kind, and every kind on is the plain right", () => {
    const less = toggle(["read", "propose"], "read", "people");
    expect(less).toContain("propose");
    expect(less).not.toContain("read");
    expect(less).not.toContain("read:people");
    expect(less.filter((r) => r.startsWith("read:"))).toHaveLength(6);
    expect(toggle(less, "read", "people").sort()).toEqual(["propose", "read"]);
    expect(rightsLine(["propose"])).toBe("Write-only · no reads");
    expect(rightsLine(["read:preferences", "propose:tasks", "decide"])).toBe("Reads rules · proposes commitments · answers cards");
  });
});

describe("Agents", () => {
  it("lists each agent with its platform, status, rights and week", async () => {
    mtok.list.mockResolvedValue([agent("writer", { platform: "Paperclip" }), agent("old", { revoked: true })]);
    show("/agents");
    const card = (await screen.findByText("writer")).closest("a")!;
    expect(card.getAttribute("href")).toBe("/agents/writer");
    expect(within(card).getByText(/Paperclip/)).toBeTruthy();
    expect(within(card).getByText("Active")).toBeTruthy();
    expect(within(card).getByText("Reads all · proposes all")).toBeTruthy();
    expect(await within(card).findByText("1 write · 1 yes this week")).toBeTruthy();
    expect(within(card).getByText("4 min ago")).toBeTruthy();
    expect(screen.getByText("1 active · 1 revoked")).toBeTruthy();
    expect(screen.getByText("Revoked").closest("a")!.className).toContain("off");
  });

  it("says what to do when there is no agent yet", async () => {
    mtok.list.mockResolvedValue([]);
    show("/agents");
    expect(await screen.findByText("No agents yet.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Plug in an agent/ }).getAttribute("href")).toBe("/agents/new");
  });
});

describe("An agent's page", () => {
  it("shows its week and changes a right with PATCH", async () => {
    mtok.list.mockResolvedValue([agent("writer", { note: "Three post drafts each morning." })]);
    mtok.setRights.mockResolvedValue({ name: "writer", rights: ["propose", "read:assets"] });
    show("/agents/writer");
    expect(await screen.findByText("Three post drafts each morning.")).toBeTruthy();
    expect(await screen.findByText("X post format")).toBeTruthy();          // its own write, through a card
    expect(screen.getByText("You said yes")).toBeTruthy();
    expect(screen.getByText("You said no")).toBeTruthy();                   // its proposal you turned down
    expect(screen.queryByText("Ken GTM")).toBeNull();                       // another agent's change
    expect(screen.getByText("14 reads · 1 write")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Read commitments" }));
    await waitFor(() => expect(mtok.setRights).toHaveBeenCalledTimes(1));
    const [name, rights] = mtok.setRights.mock.calls[0]!;
    expect(name).toBe("writer");
    expect(rights).toContain("propose");
    expect(rights).not.toContain("read:tasks");
    expect(await screen.findByRole("button", { name: "Read commitments" })).toHaveProperty("ariaPressed", "false");
  });

  it("says so for a name with no token", async () => {
    mtok.list.mockResolvedValue([]);
    show("/agents/ghost");
    expect(await screen.findByText(/No agent with a token has this name/)).toBeTruthy();
  });

  it("revokes only after the confirm, and shows it revoked", async () => {
    mtok.list.mockResolvedValueOnce([agent("writer")]).mockResolvedValue([agent("writer", { revoked: true })]);
    mtok.revoke.mockResolvedValue({ revoked: true });
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(mtok.revoke).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("alertdialog", { name: "Revoke writer" });
    expect(within(confirm).getByText("Its token stops at once. What it wrote stays.")).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(mtok.revoke).toHaveBeenCalledWith("writer"));
    expect(await screen.findByText(/Revoked writer/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "Read commitments" })).toHaveProperty("disabled", true));
  });

  it("keeps the agent when you choose Keep", async () => {
    mtok.list.mockResolvedValue([agent("writer")]);
    show("/agents/writer");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mtok.revoke).not.toHaveBeenCalled();
  });
});

describe("Plug in an agent", () => {
  it("makes the token once, shows it once, and keeps Copy off before it exists", async () => {
    mtok.add.mockResolvedValue({ name: "writer", id: "ab12cd34", token: TOKEN });
    mtok.list.mockResolvedValue([agent("writer", { tokens: [{ id: "ab12cd34", revoked: false, last_used_at: null }] })]);
    const { unmount } = show("/agents/new");
    const copies = () => screen.getAllByRole("button", { name: "Copy", hidden: true });
    expect(copies().every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    const make = screen.getByRole("button", { name: "Make the token" }) as HTMLButtonElement;
    expect(make.disabled).toBe(true);                                         // no name yet
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Writer Bot" } });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("writer-bot");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "writer" } });
    fireEvent.click(screen.getByRole("button", { name: "Paperclip" }));
    fireEvent.click(screen.getByRole("button", { name: "Write-only" }));
    expect(make.disabled).toBe(false);
    fireEvent.click(make);
    await waitFor(() => expect(mtok.add).toHaveBeenCalledWith({ name: "writer", rights: ["propose"], platform: "Paperclip" }));
    const code = await screen.findByLabelText("The new token");
    await waitFor(() => expect(code.textContent).toBe(TOKEN));
    expect(code.closest(".off")).toBeNull();                                  // the shown variant
    const setup = screen.getAllByText(/Then move the token to Paperclip's secret store/).map((e) => e.closest(".snip")!)
      .find((e) => !e.closest(".off"))!;
    expect(setup.querySelector("pre")!.textContent).toContain(`Bearer ${TOKEN}`);
    expect((within(setup as HTMLElement).getByRole("button", { name: "Copy" }) as HTMLButtonElement).disabled).toBe(false);
    expect(await screen.findByText("Waiting for the first call…")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true);   // the token is made: locked
    unmount();
    show("/agents/new");                                                      // back again: the token is gone
    expect(screen.queryByText(TOKEN)).toBeNull();
    expect(screen.getByLabelText("The new token").textContent).toBe("");
  });

  it("keeps every platform's setup in one cell, so a switch never changes the height", () => {
    show("/agents/new");
    const cell = document.querySelector(".snips")!;
    expect(cell.children).toHaveLength(12);                                   // and a hidden copy of each with a real-length token
    const shown = () => [...cell.children].filter((c) => !c.classList.contains("off"));
    expect(shown()).toHaveLength(1);
    expect(shown()[0]!.textContent).toContain("claude mcp add");
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(shown()).toHaveLength(1);
    expect(shown()[0]!.textContent).toContain("[mcp_servers.ken]");
    expect(screen.getByText("Codex setup")).toBeTruthy();
  });

  it("says why when the engine refuses the name", async () => {
    mtok.add.mockRejectedValue(new Error("'owner' is taken (the owner, or an agent token in config)"));
    show("/agents/new");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "owner" } });
    fireEvent.click(screen.getByRole("button", { name: "Make the token" }));
    expect((await screen.findByRole("alert")).textContent).toContain("is taken");
    expect(screen.getAllByRole("button", { name: "Copy", hidden: true }).every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});
