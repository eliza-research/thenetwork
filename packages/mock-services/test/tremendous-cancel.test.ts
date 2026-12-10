import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("tremendous order cancel", () => {
  let mock: MockServicesServer;
  let receiver: Server;
  const deliveries: string[] = [];

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        deliveries.push(req.url ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const address = receiver.address();
    const port = typeof address === "object" && address ? address.port : 0;
    mock = await startMockServices({ port: 0, seed: 42 });
    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "tremendous", url: `http://127.0.0.1:${port}/webhooks/tremendous` }),
    });
  });

  afterAll(async () => {
    await mock.stop(true);
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  });

  const post = (path: string, body: unknown) =>
    fetch(`${mock.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const balanceCents = async () => {
    const res = await fetch(`${mock.url}/ops/tremendous/api/v2/funding_sources`);
    return (await res.json()).funding_sources[0].meta.available_cents as number;
  };

  it("a repeat cancel does not re-dispatch the webhook or move cancelled_at", async () => {
    const created = await post("/ops/tremendous/api/v2/orders", {
      external_id: "cancel-twice",
      reward: { value: { denomination: 10, currency_code: "USD" } },
    });
    expect(created.status).toBe(200);
    const order = (await created.json()).order;
    const afterCreate = await balanceCents();
    const deliveriesAfterCreate = deliveries.length;

    const first = await post(`/ops/tremendous/api/v2/orders/${order.id}/cancel`, {});
    expect(first.status).toBe(200);
    const cancelled = (await first.json()).order;
    expect(cancelled.status).toBe("CANCELLED");
    expect(typeof cancelled.cancelled_at).toBe("string");
    expect(await balanceCents()).toBe(afterCreate + 1000);
    const deliveriesAfterCancel = deliveries.length;
    expect(deliveriesAfterCancel).toBeGreaterThan(deliveriesAfterCreate);

    const second = await post(`/ops/tremendous/api/v2/orders/${order.id}/cancel`, {});
    expect(second.status).toBe(200);
    const again = (await second.json()).order;
    expect(again.status).toBe("CANCELLED");
    expect(again.cancelled_at).toBe(cancelled.cancelled_at);
    expect(await balanceCents()).toBe(afterCreate + 1000);
    expect(deliveries.length).toBe(deliveriesAfterCancel);
  });

  it("cancelling a FAILED order leaves it FAILED instead of flipping it to CANCELLED", async () => {
    const created = await post("/ops/tremendous/api/v2/orders", {
      external_id: "cancel-failed",
      force_fail: true,
      reward: { value: { denomination: 10, currency_code: "USD" } },
    });
    expect(created.status).toBe(200);
    const order = (await created.json()).order;
    expect(order.status).toBe("FAILED");
    const deliveriesAfterCreate = deliveries.length;

    const res = await post(`/ops/tremendous/api/v2/orders/${order.id}/cancel`, {});
    expect(res.status).toBe(200);
    const after = (await res.json()).order;
    expect(after.status).toBe("FAILED");
    expect(after.cancelled_at).toBeUndefined();
    expect(deliveries.length).toBe(deliveriesAfterCreate);
  });
});
