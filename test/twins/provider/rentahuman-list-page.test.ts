import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "../../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("rentahuman bounty lists page past the limit", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }),
    });
  });

  async function createBounty(title: string): Promise<string> {
    const created = (await (
      await fetch(`${mock.url}/ops/rentahuman/bounties`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, city: "Pageville" }),
      })
    ).json()) as { bounty_id: string };
    expect(created.bounty_id.startsWith("rah_")).toBe(true);
    return created.bounty_id;
  }

  it("REST list returns the remaining bounty on page 2", async () => {
    const ids = [await createBounty("Page A"), await createBounty("Page B"), await createBounty("Page C")];
    const first = (await (
      await fetch(`${mock.url}/ops/rentahuman/bounties?city=Pageville&limit=2`)
    ).json()) as { bounties: Array<{ bountyId: string }>; total: number; page: number };
    expect(first.bounties.map((b) => b.bountyId)).toEqual(ids.slice(0, 2));
    expect(first.total).toBe(3);
    expect(first.page).toBe(1);

    const second = (await (
      await fetch(`${mock.url}/ops/rentahuman/bounties?city=Pageville&limit=2&page=2`)
    ).json()) as { bounties: Array<{ bountyId: string }>; total: number; page: number };
    expect(second.bounties.map((b) => b.bountyId)).toEqual(ids.slice(2));
    expect(second.total).toBe(3);
    expect(second.page).toBe(2);
  });

  it("MCP list_bounties returns the remaining bounty on page 2", async () => {
    const ids = [await createBounty("MCP Page A"), await createBounty("MCP Page B"), await createBounty("MCP Page C")];
    const res = await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "list-page-2",
        method: "tools/call",
        params: { name: "list_bounties", arguments: { city: "Pageville", limit: 2, page: 2 } },
      }),
    });
    const body = (await res.json()) as {
      result: { structuredContent: { bounties: Array<{ bountyId: string }>; total: number; page: number } };
    };
    expect(body.result.structuredContent.bounties.map((b) => b.bountyId)).toEqual(ids.slice(2));
    expect(body.result.structuredContent.total).toBe(3);
    expect(body.result.structuredContent.page).toBe(2);
  });

  it("MCP list_bounties defaults to page 1 with the full total", async () => {
    await createBounty("MCP Default A");
    await createBounty("MCP Default B");
    await createBounty("MCP Default C");
    const res = await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "list-page-1",
        method: "tools/call",
        params: { name: "list_bounties", arguments: { city: "Pageville", limit: 2 } },
      }),
    });
    const body = (await res.json()) as {
      result: { structuredContent: { bounties: unknown[]; total: number; page: number } };
    };
    expect(body.result.structuredContent.bounties).toHaveLength(2);
    expect(body.result.structuredContent.total).toBe(3);
    expect(body.result.structuredContent.page).toBe(1);
  });
});
