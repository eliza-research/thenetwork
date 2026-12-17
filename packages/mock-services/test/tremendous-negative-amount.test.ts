import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("tremendous order amount validation", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 11, 18, 2, 45, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  const api = () => `${server.url}/ops/tremendous/api/v2`;

  async function balanceCents(): Promise<number> {
    const res = await fetch(`${api()}/funding_sources`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      funding_sources: [{ meta: { available_cents: number } }];
    };
    return body.funding_sources[0].meta.available_cents;
  }

  function postOrder(body: unknown): Promise<Response> {
    return fetch(`${api()}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("rejects a negative amount_cents instead of crediting the funding source", async () => {
    const before = await balanceCents();
    const res = await postOrder({ amount_cents: -100_000 });
    expect(res.status).toBe(400);
    expect(await balanceCents()).toBe(before);

    const list = await fetch(`${api()}/orders`);
    const listed = (await list.json()) as { orders: unknown[] };
    expect(listed.orders).toEqual([]);
  });

  it("rejects zero and fractional amounts and a negative denomination", async () => {
    const before = await balanceCents();
    for (const body of [
      { amount_cents: 0 },
      { amount_cents: 10.5 },
      { reward: { value: { denomination: -5, currency_code: "USD" } } },
      { reward: { value: { denomination: 0.001, currency_code: "USD" } } },
    ]) {
      const res = await postOrder(body);
      expect(res.status).toBe(400);
    }
    expect(await balanceCents()).toBe(before);
  });

  it("still executes a positive order and debits the funding source", async () => {
    const before = await balanceCents();
    const res = await postOrder({ amount_cents: 2500 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { order: { status: string; amount_cents: number } };
    expect(body.order.status).toBe("EXECUTED");
    expect(body.order.amount_cents).toBe(2500);
    expect(await balanceCents()).toBe(before - 2500);
  });
});
