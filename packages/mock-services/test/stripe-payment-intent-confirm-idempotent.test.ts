import { describe, expect, test } from "vitest";
import type { ServiceContext } from "../src/http-helpers.ts";
import { handleStripeRequest } from "../src/services/stripe.ts";

function makeCtx(events: string[]): ServiceContext {
  let n = 0;
  return {
    state: {
      seed: 42,
      startMs: Date.UTC(2026, 10, 1, 14, 0, 0),
      sessionId: "stripe-confirm-test",
      stripeBalanceCents: 1_000_000,
      stripeTransfers: new Map(),
      opsRecords: new Map(),
      webhooks: new Map(),
    },
    registry: {
      clock: { now: () => Date.UTC(2026, 10, 1, 14, 0, 0) },
      nextId: (_state: unknown, prefix: string) => `${prefix}_${++n}`,
    },
    chaos: {
      checkRateLimit: () => ({
        result: { limit: 200, remaining: 199, retryAfterSec: 0, allowed: true, resetAtSec: 0 },
      }),
    },
    webhooks: {
      dispatch: async (_state: unknown, _service: string, type: string) => {
        events.push(type);
        return [{ deliveryId: `d${events.length}`, url: "http://sink.test/wh", ok: true, status: 200 }];
      },
    },
    baseUrl: "http://mock.test",
  } as unknown as ServiceContext;
}

async function call(ctx: ServiceContext, method: string, path: string, body?: Record<string, unknown>) {
  const req = new Request(`http://mock.test${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await handleStripeRequest(ctx, req, new URL(`http://mock.test${path}`));
  if (!result) throw new Error(`unhandled ${method} ${path}`);
  return { status: result.response.status, json: (await result.response.json()) as Record<string, unknown> };
}

describe("stripe payment_intent confirm", () => {
  test("re-confirming a succeeded intent does not re-emit payment_intent.succeeded", async () => {
    const events: string[] = [];
    const ctx = makeCtx(events);
    const pi = await call(ctx, "POST", "/ops/stripe/v1/payment_intents", { amount: 5000, currency: "usd" });
    expect(pi.status).toBe(200);
    expect(pi.json.status).toBe("requires_confirmation");

    for (let i = 0; i < 3; i++) {
      const confirmed = await call(ctx, "POST", `/ops/stripe/v1/payment_intents/${pi.json.id}/confirm`, {});
      expect(confirmed.status).toBe(200);
      expect(confirmed.json.status).toBe("succeeded");
    }
    expect(events.filter((e) => e === "payment_intent.succeeded")).toHaveLength(1);
  });

  test("confirming an intent created with confirm=true does not emit a second succeeded event", async () => {
    const events: string[] = [];
    const ctx = makeCtx(events);
    const pi = await call(ctx, "POST", "/ops/stripe/v1/payment_intents", {
      amount: 5000,
      currency: "usd",
      confirm: true,
    });
    expect(pi.json.status).toBe("succeeded");

    const confirmed = await call(ctx, "POST", `/ops/stripe/v1/payment_intents/${pi.json.id}/confirm`, {});
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.status).toBe("succeeded");
    expect(events.filter((e) => e === "payment_intent.succeeded")).toHaveLength(1);
  });
});
