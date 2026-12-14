import { startMockServices } from "@thenetwork/mock-services";
import { describe, expect, test } from "vitest";
import {
  createLiveFiatPayoutTransport,
  type FiatPayoutClaim,
} from "../src/fiat-payout.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const stripeClaim: FiatPayoutClaim = {
  taskId: "task-stripe-1",
  proofId: "proof-stripe-1",
  workerId: "worker-1",
  version: "live-v1",
  rail: "fiat_stripe",
  realm: "live",
  providerAccount: "acct_live_platform",
  fundingRef: "ba_live_default",
  destinationRef: "acct_dest_worker1",
  amountCents: 2_500,
  currency: "usd",
  correlation: "fiat-task:task-stripe-1:proof-stripe-1",
};

const stripeTransfer = {
  id: "tr_live_abc123",
  destination: stripeClaim.destinationRef,
  amount: stripeClaim.amountCents,
  currency: stripeClaim.currency,
  metadata: { correlation: stripeClaim.correlation, taskId: stripeClaim.taskId },
  amount_reversed: 0,
  reversed: false,
};

const tremendousClaim: FiatPayoutClaim = {
  taskId: "task-trm-1",
  proofId: "proof-trm-1",
  workerId: "worker-2",
  version: "live-v1",
  rail: "fiat_tremendous",
  realm: "live",
  providerAccount: "trm_live_org",
  fundingRef: "FUND_LIVE_1",
  destinationRef: "worker2@example.test",
  amountCents: 3_000,
  currency: "usd",
  correlation: "fiat-task:task-trm-1:proof-trm-1",
};

const tremendousOrder = {
  id: "ORD_LIVE_999",
  external_id: tremendousClaim.correlation,
  status: "EXECUTED",
  rewards: [
    {
      id: "RWD_LIVE_999",
      value: { denomination: 30, currency_code: "USD" },
      recipient: { email: tremendousClaim.destinationRef, name: tremendousClaim.workerId },
    },
  ],
};

describe("createLiveFiatPayoutTransport", () => {
  test("Stripe Transfers dispatch sends idempotency key, metadata, and settles; cold lookup reconciles via transfer_group", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: string | null }> = [];
    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : null;
      calls.push({ url, method, headers, body });

      if (method === "POST" && url === "https://api.stripe.com/v1/transfers") {
        return Promise.resolve(new Response(JSON.stringify(stripeTransfer), { status: 200 }));
      }
      if (method === "GET" && url.startsWith("https://api.stripe.com/v1/transfers?transfer_group=")) {
        return Promise.resolve(Response.json({ data: [stripeTransfer] }));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    };

    const transport = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_live_test_key" },
      fetchFn: fakeFetch,
    });
    const outcome = await transport.dispatch(stripeClaim);
    expect(outcome).toEqual({ kind: "settled", claim: stripeClaim, externalRef: "tr_live_abc123" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer sk_live_test_key");
    expect(calls[0]?.headers.get("idempotency-key")).toBe(stripeClaim.correlation);
    expect(calls[0]?.body).toContain("amount=2500");
    expect(calls[0]?.body).toContain("destination=acct_dest_worker1");
    expect(calls[0]?.body).toContain(`metadata%5Bcorrelation%5D=${encodeURIComponent(stripeClaim.correlation)}`);

    // Cold transport (simulating process restart) reconciles via readback lookup.
    const coldTransport = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_live_test_key" },
      fetchFn: fakeFetch,
    });
    const readback = await coldTransport.lookup(stripeClaim);
    expect(readback).toEqual({ kind: "settled", claim: stripeClaim, externalRef: "tr_live_abc123" });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.method).toBe("GET");
  });

  test("Stripe lookup pages past the first 100 transfers in a transfer_group", async () => {
    const fillers = Array.from({ length: 100 }, (_, i) => ({
      id: `tr_filler_${i}`,
      destination: "acct_dest_other",
      amount: 100,
      currency: "usd",
      metadata: { correlation: `fiat-task:task-stripe-1:proof-other-${i}` },
      amount_reversed: 0,
      reversed: false,
    }));
    const urls: string[] = [];
    const transport = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_live_test_key" },
      fetchFn: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        if (url.includes("starting_after=tr_filler_99")) {
          return Promise.resolve(Response.json({ object: "list", data: [stripeTransfer], has_more: false }));
        }
        return Promise.resolve(Response.json({ object: "list", data: fillers, has_more: true }));
      },
    });
    expect(await transport.lookup(stripeClaim)).toEqual({
      kind: "settled",
      claim: stripeClaim,
      externalRef: "tr_live_abc123",
    });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe(
      "https://api.stripe.com/v1/transfers?transfer_group=task-stripe-1&limit=100",
    );
    expect(urls[1]).toContain("starting_after=tr_filler_99");
  });

  test("Stripe lookup keeps the exactly-one-match rule across pages and fails closed on a truncated scan", async () => {
    const duplicate = { ...stripeTransfer, id: "tr_live_dup456" };
    const acrossPages = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_live_test_key" },
      fetchFn: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("starting_after=")) {
          return Promise.resolve(Response.json({ object: "list", data: [duplicate], has_more: false }));
        }
        return Promise.resolve(Response.json({ object: "list", data: [stripeTransfer], has_more: true }));
      },
    });
    expect(await acrossPages.lookup(stripeClaim)).toEqual({ kind: "unknown" });

    const stalled = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_live_test_key" },
      fetchFn: () =>
        Promise.resolve(Response.json({ object: "list", data: [stripeTransfer], has_more: true })),
    });
    expect(await stalled.lookup(stripeClaim)).toEqual({ kind: "unknown" });

    let endlessCalls = 0;
    const endless = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_live_test_key" },
      fetchFn: () => {
        endlessCalls += 1;
        return Promise.resolve(
          Response.json({
            object: "list",
            data: [{ ...stripeTransfer, id: `tr_page_${endlessCalls}`, metadata: { correlation: "fiat-task:other:proof" } }],
            has_more: true,
          }),
        );
      },
    });
    expect(await endless.lookup(stripeClaim)).toEqual({ kind: "unknown" });
    expect(endlessCalls).toBeLessThanOrEqual(100);
  });

  test("Tremendous Orders dispatch sends idempotency key & external_id; cold lookup reconciles via external_id", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: string | null }> = [];
    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : null;
      calls.push({ url, method, headers, body });

      if (method === "POST" && url === "https://api.tremendous.com/api/v2/orders") {
        return Promise.resolve(new Response(JSON.stringify({ order: tremendousOrder }), { status: 200 }));
      }
      if (method === "GET" && url.startsWith("https://api.tremendous.com/api/v2/orders?external_id=")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ orders: [tremendousOrder] }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    };

    const transport = createLiveFiatPayoutTransport({
      env: { TREMENDOUS_API_KEY: "trm_live_test_key" },
      fetchFn: fakeFetch,
    });
    const outcome = await transport.dispatch(tremendousClaim);
    expect(outcome).toEqual({ kind: "settled", claim: tremendousClaim, externalRef: "ORD_LIVE_999" });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer trm_live_test_key");
    expect(calls[0]?.headers.get("idempotency-key")).toBe(tremendousClaim.correlation);
    const parsed = JSON.parse(calls[0]?.body ?? "{}") as { external_id?: string; reward?: { value?: { denomination?: number } } };
    expect(parsed.external_id).toBe(tremendousClaim.correlation);
    expect(parsed.reward?.value?.denomination).toBe(30);

    const coldTransport = createLiveFiatPayoutTransport({
      env: { TREMENDOUS_API_KEY: "trm_live_test_key" },
      fetchFn: fakeFetch,
    });
    const readback = await coldTransport.lookup(tremendousClaim);
    expect(readback).toEqual({ kind: "settled", claim: tremendousClaim, externalRef: "ORD_LIVE_999" });
  });

  test("dispatch and cold readback settle the same refs against the Stripe and Tremendous twins", async () => {
    const twins = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 7 });
    try {
      const env = {
        NODE_ENV: "test",
        STRIPE_SECRET_KEY: "sk_test_twin",
        TREMENDOUS_API_KEY: "trm_test_twin",
        STRIPE_API_BASE_URL: `${twins.url}/ops/stripe`,
        TREMENDOUS_API_BASE_URL: `${twins.url}/ops/tremendous`,
      };
      const live = createLiveFiatPayoutTransport({ env });
      const dispatched = await Promise.all([stripeClaim, tremendousClaim].map((claim) => live.dispatch(claim)));
      expect(dispatched.map((outcome) => outcome.kind)).toEqual(["settled", "settled"]);

      const cold = createLiveFiatPayoutTransport({ env });
      expect(await Promise.all([stripeClaim, tremendousClaim].map((claim) => cold.lookup(claim)))).toEqual(dispatched);
    } finally {
      await twins.stop(true);
    }
  });

  test("a FAILED or CANCELLED Tremendous order never settles on dispatch or lookup", async () => {
    for (const status of ["FAILED", "CANCELLED"]) {
      const transport = createLiveFiatPayoutTransport({
        env: { TREMENDOUS_API_KEY: "trm_live_test_key" },
        fetchFn: (input, init) => {
          const method = init?.method ?? "GET";
          if (method === "POST") {
            return Promise.resolve(new Response(JSON.stringify({ order: { ...tremendousOrder, id: "ORD_DEAD_1", status } }), { status: 200 }));
          }
          return Promise.resolve(new Response(
            JSON.stringify({ orders: [{ ...tremendousOrder, id: "ORD_DEAD_1", status }] }),
            { status: 200 },
          ));
        },
      });
      expect((await transport.dispatch(tremendousClaim)).kind).toBe("no_effect");
      expect((await transport.lookup(tremendousClaim)).kind).toBe("unknown");
    }
  });

  test("Tremendous readback sees a cancellation after dispatch on the same transport", async () => {
    let status = "EXECUTED";
    const transport = createLiveFiatPayoutTransport({
      env: { TREMENDOUS_API_KEY: "trm_live_test_key" },
      fetchFn: (input, init) => {
        const method = init?.method ?? "GET";
        if (method === "POST") {
          return Promise.resolve(new Response(JSON.stringify({ order: { ...tremendousOrder, status } }), { status: 200 }));
        }
        return Promise.resolve(new Response(
          JSON.stringify({ orders: [{ ...tremendousOrder, status }] }),
          { status: 200 },
        ));
      },
    });
    expect(await transport.dispatch(tremendousClaim)).toMatchObject({ kind: "settled", externalRef: "ORD_LIVE_999" });
    expect((await transport.lookup(tremendousClaim)).kind).toBe("settled");
    status = "CANCELLED";
    expect((await transport.lookup(tremendousClaim)).kind).toBe("unknown");
    expect((await transport.dispatch(tremendousClaim)).kind).toBe("unknown");
  });

  test.each([
    { name: "mismatched external_id", order: { ...tremendousOrder, external_id: "fiat-task:other:proof" } },
    {
      name: "mismatched amount",
      order: { ...tremendousOrder, rewards: [{ ...tremendousOrder.rewards[0], value: { denomination: 25, currency_code: "USD" } }] },
    },
    {
      name: "mismatched recipient",
      order: { ...tremendousOrder, rewards: [{ ...tremendousOrder.rewards[0], recipient: { email: "other@example.test", name: "worker-9" } }] },
    },
    {
      name: "mismatched currency",
      order: { ...tremendousOrder, rewards: [{ ...tremendousOrder.rewards[0], value: { denomination: 30, currency_code: "EUR" } }] },
    },
    { name: "missing rewards", order: { ...tremendousOrder, rewards: [] } },
    { name: "two rewards", order: { ...tremendousOrder, rewards: [tremendousOrder.rewards[0], tremendousOrder.rewards[0]] } },
  ])("Tremendous EXECUTED order with $name cannot settle on dispatch or readback", async ({ order }) => {
    const transport = createLiveFiatPayoutTransport({
      env: { TREMENDOUS_API_KEY: "trm_live_test_key" },
      fetchFn: (_input, init) =>
        Promise.resolve(Response.json(init?.method === "POST" ? { order } : { orders: [order] })),
    });
    expect(await transport.dispatch(tremendousClaim)).toEqual({ kind: "unknown" });
    expect(await transport.lookup(tremendousClaim)).toEqual({ kind: "unknown" });
  });

  test("Tremendous readback with two orders for one correlation cannot settle", async () => {
    const transport = createLiveFiatPayoutTransport({
      env: { TREMENDOUS_API_KEY: "trm_live_test_key" },
      fetchFn: () =>
        Promise.resolve(Response.json({ orders: [tremendousOrder, { ...tremendousOrder, id: "ORD_LIVE_1000" }] })),
    });
    expect(await transport.lookup(tremendousClaim)).toEqual({ kind: "unknown" });
  });

  test("Tremendous readback cannot settle a claim with a different amount and recipient", async () => {
    const twins = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 7 });
    try {
      const env = {
        NODE_ENV: "test",
        TREMENDOUS_API_KEY: "trm_test_twin",
        TREMENDOUS_API_BASE_URL: `${twins.url}/ops/tremendous`,
      };
      const first = await createLiveFiatPayoutTransport({ env }).dispatch(tremendousClaim);
      expect(first.kind).toBe("settled");
      const replayedClaim: FiatPayoutClaim = {
        ...tremendousClaim,
        taskId: "task-trm-2",
        proofId: "proof-trm-2",
        workerId: "worker-9",
        destinationRef: "worker9@example.test",
        amountCents: 5_000,
      };
      const cold = createLiveFiatPayoutTransport({ env });
      expect(await cold.lookup(replayedClaim)).toEqual({ kind: "unknown" });
      expect(await cold.lookup(tremendousClaim)).toEqual(first);
    } finally {
      await twins.stop(true);
    }
  });

  test("Stripe readback sees partial and full reversals after dispatch on the same transport", async () => {
    const twins = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 7 });
    try {
      const base = `${twins.url}/ops/stripe`;
      const env = { NODE_ENV: "test", STRIPE_SECRET_KEY: "sk_test_twin", STRIPE_API_BASE_URL: base };
      const transport = createLiveFiatPayoutTransport({ env });
      const sent = await transport.dispatch(stripeClaim);
      if (sent.kind !== "settled") throw new Error("Expected the initial transfer to settle");
      expect(await transport.lookup(stripeClaim)).toEqual(sent);
      for (const amount of [1000, 1500]) {
        const reversal = await fetch(`${base}/v1/transfers/${encodeURIComponent(sent.externalRef)}/reversals`, {
          method: "POST",
          headers: { authorization: "Bearer sk_test_twin" },
          body: new URLSearchParams({ amount: String(amount) }),
        });
        expect(reversal.ok).toBe(true);
        expect(await reversal.json()).toMatchObject({ transfer: sent.externalRef, amount });
        expect(await transport.lookup(stripeClaim)).toEqual({ kind: "unknown" });
        expect(await transport.dispatch(stripeClaim)).toEqual({ kind: "unknown" });
        expect(await createLiveFiatPayoutTransport({ env }).lookup(stripeClaim)).toEqual({ kind: "unknown" });
      }
    } finally {
      await twins.stop(true);
    }
  });

  test.each([
    { name: "fully reversed", fields: { reversed: true, amount_reversed: 2500 }, dispatch: "no_effect" },
    { name: "partially reversed", fields: { amount_reversed: 1000 }, dispatch: "unknown" },
    { name: "mismatched amount", fields: { amount: 3000, amount_reversed: 2500 }, dispatch: "unknown" },
    { name: "contradictory flag", fields: { reversed: true, amount_reversed: 1000 }, dispatch: "unknown" },
    { name: "excess reversal", fields: { amount_reversed: 2501, reversed: true }, dispatch: "unknown" },
    { name: "negative reversal", fields: { amount_reversed: -1 }, dispatch: "unknown" },
    { name: "invalid reversal", fields: { amount_reversed: "2500" }, dispatch: "unknown" },
    { name: "missing reversal", fields: { amount_reversed: undefined }, dispatch: "unknown" },
    { name: "invalid flag", fields: { reversed: "false" }, dispatch: "unknown" },
  ])("Stripe $name cannot settle on dispatch or readback", async ({ fields, dispatch }) => {
    const transfer = { ...stripeTransfer, ...fields };
    const transport = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_test_twin" },
      fetchFn: (_input, init) => Promise.resolve(Response.json(init?.method === "POST" ? transfer : { data: [transfer] })),
    });
    expect((await transport.dispatch(stripeClaim)).kind).toBe(dispatch);
    expect(await transport.lookup(stripeClaim)).toEqual({ kind: "unknown" });
  });

  test("rejects non-provider base URL overrides so live keys are never sent to an arbitrary host", async () => {
    const neverFetch: typeof fetch = () => Promise.reject(new Error("fetch must not be called"));
    expect(() =>
      createLiveFiatPayoutTransport({
        env: { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_API_BASE_URL: "https://evil.example" },
        fetchFn: neverFetch,
      }),
    ).toThrow(/STRIPE_API_BASE_URL/);
    expect(() =>
      createLiveFiatPayoutTransport({
        env: { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_API_BASE_URL: "http://api.stripe.com" },
        fetchFn: neverFetch,
      }),
    ).toThrow(/STRIPE_API_BASE_URL/);
    expect(() =>
      createLiveFiatPayoutTransport({
        env: { TREMENDOUS_API_KEY: "trm_live_x", TREMENDOUS_API_BASE_URL: "https://evil.example" },
        fetchFn: neverFetch,
      }),
    ).toThrow(/TREMENDOUS_API_BASE_URL/);
    expect(() =>
      createLiveFiatPayoutTransport({
        env: { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_API_BASE_URL: "http://127.0.0.1:9999/ops/stripe" },
        fetchFn: neverFetch,
      }),
    ).toThrow(/STRIPE_API_BASE_URL/);

    const providerCalls: string[] = [];
    const providerTransport = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_API_BASE_URL: "https://api.stripe.com/" },
      fetchFn: (input) => {
        providerCalls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        return Promise.resolve(new Response(JSON.stringify({ ...stripeTransfer, id: "tr_live_ok" }), { status: 200 }));
      },
    });
    expect((await providerTransport.dispatch(stripeClaim)).kind).toBe("settled");
    expect(providerCalls).toEqual(["https://api.stripe.com/v1/transfers"]);

    const twinCalls: string[] = [];
    const twinTransport = createLiveFiatPayoutTransport({
      env: {
        NODE_ENV: "test",
        STRIPE_SECRET_KEY: "sk_test_twin",
        STRIPE_API_BASE_URL: "http://127.0.0.1:9999/ops/stripe",
      },
      fetchFn: (input) => {
        twinCalls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        return Promise.resolve(new Response(JSON.stringify({ ...stripeTransfer, id: "tr_twin_ok" }), { status: 200 }));
      },
    });
    expect((await twinTransport.dispatch(stripeClaim)).kind).toBe("settled");
    expect(twinCalls).toEqual(["http://127.0.0.1:9999/ops/stripe/v1/transfers"]);
  });

  test("classifies 4xx/429 and missing credentials as no_effect, and 408/5xx/network errors as unknown", async () => {
    const missing = createLiveFiatPayoutTransport({ env: {} });
    expect((await missing.dispatch(stripeClaim)).kind).toBe("no_effect");
    expect((await missing.dispatch(tremendousClaim)).kind).toBe("no_effect");

    const t429 = createLiveFiatPayoutTransport({
      env: { TREMENDOUS_API_KEY: "k" },
      fetchFn: () => Promise.resolve(new Response("rate limited", { status: 429 })),
    });
    expect((await t429.dispatch(tremendousClaim)).kind).toBe("no_effect");

    const t502 = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "k" },
      fetchFn: () => Promise.resolve(new Response("bad gateway", { status: 502 })),
    });
    expect((await t502.dispatch(stripeClaim)).kind).toBe("unknown");

    const tNet = createLiveFiatPayoutTransport({
      env: { STRIPE_SECRET_KEY: "k" },
      fetchFn: () => Promise.reject(new Error("socket hang up")),
    });
    expect((await tNet.dispatch(stripeClaim)).kind).toBe("unknown");
  });

  test("createMarketingServer wires live fiat transport only when MARKETING_LIVE_BILLING=1, credentials, and verified destinations are all present", async () => {
    const baseStore = new MemoryMarketingStore();
    const srvOff = await createMarketingServer({
      store: baseStore,
      port: 0,
      token: "test-token-fiat-off-1234567890",
      env: {
        MARKETING_LIVE_BILLING: "1",
        STRIPE_SECRET_KEY: "sk_live_x",
        PLATFORM_HASH_KEY: "test-hash-key-for-fiat-payout",
      },
    });
    try {
      const res = await fetch(`${srvOff.url}/api/overview`, {
        headers: { authorization: "Bearer test-token-fiat-off-1234567890" },
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { adapters?: Array<{ id?: string; readiness?: string }> };
      const payout = json.adapters?.find((a) => a.id === "payouts");
      expect(payout?.readiness).toBe("blocked");
    } finally {
      await srvOff.stop();
    }

    const verifiedStore = Object.assign(new MemoryMarketingStore(), {
      hasVerifiedFiatDestinations: () => true,
    });
    const srvOn = await createMarketingServer({
      store: verifiedStore,
      port: 0,
      token: "test-token-fiat-on-1234567890",
      env: {
        MARKETING_LIVE_BILLING: "1",
        STRIPE_SECRET_KEY: "sk_live_x",
        PLATFORM_HASH_KEY: "test-hash-key-for-fiat-payout",
      },
    });
    try {
      const res = await fetch(`${srvOn.url}/api/overview`, {
        headers: { authorization: "Bearer test-token-fiat-on-1234567890" },
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { adapters?: Array<{ id?: string; readiness?: string }> };
      const payout = json.adapters?.find((a) => a.id === "payouts");
      expect(payout?.readiness).toBe("ready");
    } finally {
      await srvOn.stop();
    }
  });
});
