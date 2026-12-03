import { afterEach, describe, expect, it, vi } from "vitest";
import { Unauthorized, api } from "./api";

function reply(status: number, body: unknown) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
}

afterEach(() => vi.unstubAllGlobals());

describe("api", () => {
  it("calls an MCP tool over JSON-RPC as the UI and parses its JSON text", async () => {
    const fetch = reply(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "[]" }] } });
    vi.stubGlobal("fetch", fetch);
    expect(await api.pending()).toEqual([]);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/mcp");
    expect(new Headers(init?.headers).get("x-ken-ui")).toBe("1");
    expect(JSON.parse(init?.body as string)).toMatchObject({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "pending", arguments: {} },
    });
  });

  it("turns a 401 into Unauthorized, so the app can send the owner to /login", async () => {
    vi.stubGlobal("fetch", reply(401, {}));
    await expect(api.tasks("today")).rejects.toBeInstanceOf(Unauthorized);
  });
});
