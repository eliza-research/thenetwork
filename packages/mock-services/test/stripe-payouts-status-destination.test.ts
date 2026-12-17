import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startMockServices, type MockServicesHandle } from "../src/index.js";

let handle: MockServicesHandle;
let base: string;

beforeAll(async () => {
  handle = await startMockServices({ port: 0, seed: 42 });
  base = handle.url;
});

afterAll(async () => {
  await handle.close();
});

async function createPayout(amount: number, destination: string): Promise<string> {
  const body = new URLSearchParams({
    amount: String(amount),
    currency: "usd",
    destination,
  });
  const res = await fetch(`${base}/ops/stripe/v1/payouts`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { id: string };
  return json.id;
}

async function listPayoutIds(query: string): Promise<string[]> {
  const res = await fetch(`${base}/ops/stripe/v1/payouts${query}`);
  expect(res.status).toBe(200);
  const json = (await res.json()) as { data: Array<{ id: string }> };
  return json.data.map((payout) => payout.id);
}

describe("stripe list payouts status and destination filters", () => {
  it("filters by destination", async () => {
    const first = await createPayout(1000, "ba_alpha");
    const second = await createPayout(2000, "ba_beta");
    const third = await createPayout(3000, "ba_alpha");
    expect(await listPayoutIds("?destination=ba_alpha")).toEqual([first, third]);
    expect(await listPayoutIds("?destination=ba_beta")).toEqual([second]);
    expect(await listPayoutIds("?destination=ba_unknown")).toEqual([]);
  });

  it("filters by status, combined with destination", async () => {
    const ids = await listPayoutIds("");
    expect(ids.length).toBeGreaterThan(0);
    expect(await listPayoutIds("?status=paid")).toEqual(ids);
    expect(await listPayoutIds("?status=failed")).toEqual([]);
    expect(await listPayoutIds("?status=paid&destination=ba_beta")).toEqual([ids[1]]);
    expect(await listPayoutIds("?status=canceled&destination=ba_beta")).toEqual([]);
  });
});
