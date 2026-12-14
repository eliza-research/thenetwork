import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let handle: MockServicesServer;
let base: string;
beforeAll(async () => {
  handle = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 11, 6, 12, 0, 0) });
  base = handle.url;
  await fetch(`${base}/_mock/reset`, { method: "POST" });
});
afterAll(async () => {
  await handle.stop(true);
});

async function call(name: string, bountyId: string): Promise<{ error?: { code?: number } }> {
  const res = await fetch(`${base}/ops/rentahuman/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { bounty_id: bountyId, proof: "done" } } }),
  });
  return res.json();
}

describe("rentahuman bounty transitions", () => {
  it("refuses out-of-order claim, submit and approve", async () => {
    const created = await fetch(`${base}/ops/rentahuman/bounties`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Photo", city: "nyc" }),
    });
    const id = (await created.json()).bounty_id as string;
    expect((await call("approve_bounty", id)).error?.code).toBe(-32001);
    expect((await call("submit_proof", id)).error?.code).toBe(-32001);
    expect((await call("claim_bounty", id)).error).toBeUndefined();
    expect((await call("claim_bounty", id)).error?.code).toBe(-32001);
    expect((await call("approve_bounty", id)).error?.code).toBe(-32001);
    expect((await call("submit_proof", id)).error).toBeUndefined();
    expect((await call("submit_proof", id)).error?.code).toBe(-32001);
    expect((await call("claim_bounty", id)).error?.code).toBe(-32001);
    expect((await call("approve_bounty", id)).error).toBeUndefined();
    expect((await call("approve_bounty", id)).error?.code).toBe(-32001);
  });
});
