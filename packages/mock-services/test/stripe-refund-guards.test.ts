import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Stripe twin PaymentIntent confirm and refund guards", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  it("refuses double-confirming a succeeded PaymentIntent and enforces refund state and remaining-amount bounds", async () => {
    const mock = await startMockServices({ port: 0 });
    servers.push(mock);

    const post = async (path: string, body?: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}/ops/stripe/v1${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };

    // 0. Missing payment_intent on refund -> 400 parameter_missing
    const omittedRefund = await post("/refunds", { amount: 999999 });
    assert.equal(omittedRefund.status, 400);
    assert.equal(omittedRefund.json.error?.code, "parameter_missing");

    // 1. Unknown PaymentIntent on refund -> 404
    const missingRefund = await post("/refunds", { payment_intent: "pi_missing", amount: 500 });
    assert.equal(missingRefund.status, 404);
    assert.equal(missingRefund.json.error?.code, "resource_missing");

    // 2. Unconfirmed PaymentIntent cannot be refunded -> 400
    const created = await post("/payment_intents", { amount: 5000, currency: "usd" });
    assert.equal(created.status, 200);
    const piId = created.json.id as string;

    const unconfirmedRefund = await post("/refunds", { payment_intent: piId, amount: 1000 });
    assert.equal(unconfirmedRefund.status, 400);
    assert.equal(unconfirmedRefund.json.error?.code, "charge_not_succeeded");

    // 3. First confirm succeeds; second confirm fails -> 400
    const firstConfirm = await post(`/payment_intents/${piId}/confirm`);
    assert.equal(firstConfirm.status, 200);
    assert.equal(firstConfirm.json.status, "succeeded");

    const secondConfirm = await post(`/payment_intents/${piId}/confirm`);
    assert.equal(secondConfirm.status, 400);
    assert.equal(secondConfirm.json.error?.code, "payment_intent_unexpected_state");

    // 4. Partial refund succeeds, over-refund fails, exact remaining succeeds, further refund fails
    const r1 = await post("/refunds", { payment_intent: piId, amount: 3000 });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.amount, 3000);

    const over = await post("/refunds", { payment_intent: piId, amount: 2500 });
    assert.equal(over.status, 400);
    assert.equal(over.json.error?.code, "charge_already_refunded");

    const r2 = await post("/refunds", { payment_intent: piId });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.amount, 2000);

    const exhausted = await post("/refunds", { payment_intent: piId });
    assert.equal(exhausted.status, 400);
  });
});
