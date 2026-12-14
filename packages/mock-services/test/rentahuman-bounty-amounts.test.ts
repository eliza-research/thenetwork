import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("rentahuman bounty amount validation", () => {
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

  async function postBounty(body: unknown): Promise<Response> {
    return fetch(`${mock.url}/ops/rentahuman/bounties`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function callCreateBounty(args: unknown): Promise<Record<string, any>> {
    const res = await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "amounts",
        method: "tools/call",
        params: { name: "create_bounty", arguments: args },
      }),
    });
    return res.json();
  }

  async function bountyTotal(): Promise<number> {
    const list = (await (await fetch(`${mock.url}/ops/rentahuman/bounties`)).json()) as { total: number };
    return list.total;
  }

  it("REST rejects explicitly non-positive amounts with 400 before creating anything", async () => {
    const before = await bountyTotal();
    for (const body of [
      { title: "Neg pay", pay: { amount: -100 } },
      { title: "Zero cents", budget_cents: 0 },
      { title: "Neg escrow", total_escrow_usd: -10 },
    ]) {
      const res = await postBounty(body);
      expect(res.status).toBe(400);
    }
    expect(await bountyTotal()).toBe(before);
  });

  it("REST defaults unspecified amounts to $50 and honors positive amounts", async () => {
    const defaulted = (await (await postBounty({ title: "Defaulted" })).json()) as {
      bounty: { totalEscrowUsd: number };
    };
    expect(defaulted.bounty.totalEscrowUsd).toBe(50);

    const paid = (await (await postBounty({ title: "Paid", pay: { amount: 100 } })).json()) as {
      bounty: { totalEscrowUsd: number };
    };
    expect(paid.bounty.totalEscrowUsd).toBe(1.18);
  });

  it("REST rejects sub-cent and non-numeric explicit amounts with 400 before creating anything", async () => {
    const before = await bountyTotal();
    for (const body of [
      { title: "Sub-cent cents", budget_cents: 0.4 },
      { title: "Sub-cent pay", pay: { amount: 0.001 } },
      { title: "String amount", pay: { amount: "-100" } },
    ]) {
      const res = await postBounty(body);
      expect(res.status).toBe(400);
    }
    expect(await bountyTotal()).toBe(before);
  });

  it("MCP rejects sub-cent and non-numeric explicit amounts with -32602", async () => {
    for (const args of [{ budget_cents: 0.4 }, { pay: { amount: 0.001 } }, { pay: { amount: "-100" } }]) {
      const rejected = await callCreateBounty(args);
      expect(rejected.error?.code).toBe(-32602);
    }
  });

  it("MCP rejects explicitly non-positive amounts with -32602 and defaults unspecified to $50", async () => {
    const rejected = await callCreateBounty({ pay: { amount: -100 } });
    expect(rejected.error?.code).toBe(-32602);

    const defaulted = await callCreateBounty({});
    expect(defaulted.result?.structuredContent?.charge?.amount).toBe(5000);

    const paid = await callCreateBounty({ pay: { amount: 100 } });
    expect(paid.result?.structuredContent?.charge?.amount).toBe(118);
  });
});