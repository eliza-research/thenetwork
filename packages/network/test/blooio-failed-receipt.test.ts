import { describe, expect, test } from "vitest";
import { LeakGuard } from "@thenetwork/core";
import { SimClock } from "../../core/src/clock.ts";
import { BlooioAdapter, McpInboxAdapter } from "../src/transport/adapters.ts";
import { DEFAULT_BRAND_SENDER_POOLS, MultiChannelTransportRouter } from "../src/transport/router.ts";
import { MemoryTcpaConsentStore } from "../src/transport/tcpa-consent.ts";
import type { TransportMessage } from "../src/transport/types.ts";

function makeMessage(idempotencyKey = "k-blooio-failed"): TransportMessage {
  return {
    idempotencyKey,
    personId: "p-1",
    recipient: "+12125550199",
    brand: "love",
    text: "Your coffee meetup is confirmed for 3pm.",
  };
}

async function makeRouter(blooio: BlooioAdapter, mcp?: McpInboxAdapter): Promise<MultiChannelTransportRouter> {
  const clock = new SimClock(Date.UTC(2026, 11, 21, 12, 0, 0));
  const consentStore = new MemoryTcpaConsentStore(clock);
  for (const channelType of ["blooio", "mcp"] as const) {
    await consentStore.recordOptIn({
      personId: "p-1",
      phone: "+12125550199",
      brandFamily: "love",
      channelType,
      source: "web_double_opt_in",
      optInText: "I agree to updates.",
    });
  }
  return new MultiChannelTransportRouter({
    clock,
    consentStore,
    adapters: mcp ? [blooio, mcp] : [blooio],
    leakGuard: new LeakGuard({ canaryShapes: true, contacts: true }),
  });
}

describe("BlooioAdapter failed delivery receipts", () => {
  test("inner adapter returning status=failed fails closed, allows failover, and never caches a false-positive receipt", async () => {
    let innerCalls = 0;
    const blooio = new BlooioAdapter({
      inner: {
        kind: "blooio",
        async send() {
          innerCalls++;
          return {
            providerMessageId: "failed-id-1",
            status: "failed",
            sentAt: Date.now(),
          };
        },
      },
    });
    const mcp = new McpInboxAdapter();
    const router = await makeRouter(blooio, mcp);

    const first = await router.send(makeMessage("k-inner-failed"));
    expect(innerCalls).toBe(1);
    expect(first.deliveredChannel).toBe("mcp");
    expect(mcp.delivered).toHaveLength(1);

    // Without MCP fallback, retrying must NOT suppress as duplicate of a fake blooio delivery.
    let singleCalls = 0;
    const blooioOnly = new BlooioAdapter({
      inner: {
        kind: "blooio",
        async send() {
          singleCalls++;
          return {
            providerMessageId: `failed-id-${singleCalls}`,
            status: singleCalls === 1 ? "failed" : "sent",
            sentAt: Date.now(),
          };
        },
      },
    });
    const singleRouter = await makeRouter(blooioOnly);

    const attempt1 = await singleRouter.send(makeMessage("k-retry-after-fail"));
    expect(attempt1.ok).toBe(false);
    expect(attempt1.duplicateSuppressed).not.toBe(true);

    const attempt2 = await singleRouter.send(makeMessage("k-retry-after-fail"));
    expect(attempt2.ok).toBe(true);
    expect(attempt2.deliveredChannel).toBe("blooio");
    expect(attempt2.duplicateSuppressed).not.toBe(true);
    expect(singleCalls).toBe(2);

    const attempt3 = await singleRouter.send(makeMessage("k-retry-after-fail"));
    expect(attempt3.ok).toBe(true);
    expect(attempt3.duplicateSuppressed).toBe(true);
    expect(singleCalls).toBe(2);
  });

  test.each([
    ["top-level status=failed", { ok: true, id: "m1", status: "failed" }],
    ["nested data.status=undelivered", { ok: true, data: { id: "m2", status: "undelivered" } }],
    ["opted_out propagates stop", { ok: true, data: { id: "m3", status: "opted_out" } }],
  ] as const)("HTTP 200 with %s returns ok=false instead of treating it as delivered", async (_label, payload) => {
    const blooio = new BlooioAdapter({
      baseUrl: "https://blooio.example.invalid",
      fetchImpl: async () => Response.json(payload, { status: 200 }),
    });
    const res = await blooio.send({
      message: makeMessage("k-http-failed"),
      senderPool: DEFAULT_BRAND_SENDER_POOLS.love,
      atMs: Date.UTC(2026, 11, 21, 12, 0, 0),
    });
    expect(res.ok).toBe(false);
    if (_label.includes("opted_out")) {
      expect(res.stopPropagated).toBe(true);
    }
  });
});
