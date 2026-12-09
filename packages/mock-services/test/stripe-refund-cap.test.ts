import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("stripe refunds", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("caps cumulative refunds at the payment intent amount", async () => {
    const post = (path: string, body: Record<string, unknown>) =>
      fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const pi = (await (
      await post("/ops/stripe/v1/payment_intents", { amount: 5000, currency: "usd", confirm: true })
    ).json()) as { id: string; status: string };
    expect(pi.status).toBe("succeeded");

    const first = await post("/ops/stripe/v1/refunds", { payment_intent: pi.id, amount: 4000 });
    expect(first.status).toBe(200);

    const overCap = await post("/ops/stripe/v1/refunds", { payment_intent: pi.id, amount: 2000 });
    expect(overCap.status).toBe(400);
    const overCapBody = (await overCap.json()) as { error: { code: string } };
    expect(overCapBody.error.code).toBe("charge_already_refunded");

    const rest = await post("/ops/stripe/v1/refunds", { payment_intent: pi.id });
    expect(rest.status).toBe(200);
    const restBody = (await rest.json()) as { amount: number };
    expect(restBody.amount).toBe(1000);

    const drained = await post("/ops/stripe/v1/refunds", { payment_intent: pi.id, amount: 1 });
    expect(drained.status).toBe(400);

    const unknown = await post("/ops/stripe/v1/refunds", { payment_intent: "pi_missing", amount: 100 });
    expect(unknown.status).toBe(404);

    const noIntent = await post("/ops/stripe/v1/refunds", { amount: 999999 });
    expect(noIntent.status).toBe(400);
    const noIntentBody = (await noIntent.json()) as { error: { code: string } };
    expect(noIntentBody.error.code).toBe("parameter_missing");
  });
});
