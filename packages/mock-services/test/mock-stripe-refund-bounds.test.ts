import { describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

async function setup() {
  const server = await startMockServices({ port: 0, seed: 1 });
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${server.url}/ops/stripe${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const intent = async (confirm: boolean) => {
    const created = await post("/v1/payment_intents", { amount: 5000, currency: "usd", confirm });
    return created.json.id as string;
  };
  return { server, post, intent };
}

describe("mock stripe refund bounds", () => {
  test("refuses a refund for a missing or not-yet-succeeded payment intent", async () => {
    const { server, post, intent } = await setup();
    try {
      expect((await post("/v1/refunds", { payment_intent: "pi_missing", amount: 100 })).status).toBe(400);
      const pending = await intent(false);
      expect((await post("/v1/refunds", { payment_intent: pending, amount: 100 })).status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });

  test("refuses a refund above the unrefunded amount and defaults to the remainder", async () => {
    const { server, post, intent } = await setup();
    try {
      const pi = await intent(true);
      expect((await post("/v1/refunds", { payment_intent: pi, amount: 5001 })).status).toBe(400);
      const partial = await post("/v1/refunds", { payment_intent: pi, amount: 4000 });
      expect(partial.status).toBe(200);
      expect(partial.json.amount).toBe(4000);
      expect((await post("/v1/refunds", { payment_intent: pi, amount: 1001 })).status).toBe(400);
      const rest = await post("/v1/refunds", { payment_intent: pi });
      expect(rest.status).toBe(200);
      expect(rest.json.amount).toBe(1000);
      expect((await post("/v1/refunds", { payment_intent: pi })).status).toBe(400);
    } finally {
      await server.stop(true);
    }
  });

  test("refuses a non-integer or non-positive refund amount", async () => {
    const { server, post, intent } = await setup();
    try {
      const pi = await intent(true);
      for (const amount of [10.5, 0, -5]) {
        expect((await post("/v1/refunds", { payment_intent: pi, amount })).status).toBe(400);
      }
      expect((await post("/v1/refunds", { payment_intent: pi, amount: 100 })).status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });

  test("refuses a refund currency that does not match the payment intent", async () => {
    const { server, post, intent } = await setup();
    try {
      const pi = await intent(true);
      expect((await post("/v1/refunds", { payment_intent: pi, amount: 100, currency: "eur" })).status).toBe(400);
      expect((await post("/v1/refunds", { payment_intent: pi, amount: 100, currency: "usd" })).status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });
});
