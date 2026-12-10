import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("stripe transfer reversals", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function post(path: string, body: Record<string, unknown>): Promise<Response> {
    return fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("rejects zero and over-remaining reversal amounts without recording a reversal", async () => {
    const transfer = (await (
      await post("/ops/stripe/v1/transfers", { amount: 1000, destination: "acct_mock" })
    ).json()) as { id: string };

    const zero = await post(`/ops/stripe/v1/transfers/${transfer.id}/reversals`, { amount: 0 });
    expect(zero.status).toBe(400);

    const over = await post(`/ops/stripe/v1/transfers/${transfer.id}/reversals`, { amount: 1001 });
    expect(over.status).toBe(400);

    const after = (await (
      await fetch(`${mock.url}/ops/stripe/v1/transfers/${transfer.id}`)
    ).json()) as { amount_reversed: number; reversals: { data: unknown[] } };
    expect(after.amount_reversed).toBe(0);
    expect(after.reversals.data).toHaveLength(0);

    const partial = await post(`/ops/stripe/v1/transfers/${transfer.id}/reversals`, { amount: 400 });
    expect(partial.status).toBe(200);

    const repeatOver = await post(`/ops/stripe/v1/transfers/${transfer.id}/reversals`, {
      amount: 601,
    });
    expect(repeatOver.status).toBe(400);

    const final = (await (
      await fetch(`${mock.url}/ops/stripe/v1/transfers/${transfer.id}`)
    ).json()) as { amount_reversed: number; reversals: { data: unknown[] } };
    expect(final.amount_reversed).toBe(400);
    expect(final.reversals.data).toHaveLength(1);
  });
});
