import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("tremendous order amounts", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects non-positive payout amounts instead of minting funding balance", async () => {
    const create = (body: Record<string, unknown>) =>
      fetch(`${mock.url}/ops/tremendous/api/v2/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const balance = async () => {
      const res = await fetch(`${mock.url}/ops/tremendous/api/v2/funding_sources`);
      const json = (await res.json()) as {
        funding_sources: Array<{ meta: { available_cents: number } }>;
      };
      return json.funding_sources[0]!.meta.available_cents;
    };

    const before = await balance();

    // A negative amount_cents used to pass the balance check and then
    // *increase* the funding balance (balance -= negative).
    expect((await create({ amount_cents: -10_000 })).status).toBe(400);
    expect((await create({ amount_cents: 0 })).status).toBe(400);
    expect((await create({ amount_cents: 10.5 })).status).toBe(400);
    // A negative denomination used to fall back to the $25 default charge.
    expect(
      (await create({ reward: { value: { denomination: -5, currency_code: "USD" } } })).status,
    ).toBe(400);
    // A sub-cent denomination used to round to a free $0 executed reward.
    expect(
      (await create({ reward: { value: { denomination: 0.001, currency_code: "USD" } } })).status,
    ).toBe(400);

    expect(await balance()).toBe(before);

    const ok = await create({ amount_cents: 2500 });
    expect(ok.status).toBe(200);
    expect(await balance()).toBe(before - 2500);
  });
});
