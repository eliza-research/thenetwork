import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Printful orders list", () => {
  let mock: MockServicesServer;
  const headers = {
    "content-type": "application/json",
    "x-mock-session": "printful-orders-list",
  };

  async function createOrder(externalId: string, confirm = false) {
    const res = await fetch(
      `${mock.url}/ops/printful/orders${confirm ? "?confirm=1" : ""}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ external_id: externalId }),
      },
    );
    expect(res.status).toBe(200);
    return (await res.json()) as {
      code: number;
      result: { external_id: string; status: string };
    };
  }

  async function listOrders(params: Record<string, string> = {}) {
    const query = new URLSearchParams(params);
    const res = await fetch(`${mock.url}/ops/printful/orders?${query.toString()}`, {
      headers,
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      code: number;
      result: Array<{ external_id: string; status: string }>;
      paging: { total: number; offset: number; limit: number };
    };
  }

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    await createOrder("pf-first");
    await createOrder("pf-second", true);
    await createOrder("pf-third");
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("returns created orders with paging", async () => {
    const listed = await listOrders();
    expect(listed.code).toBe(200);
    expect(listed.result.map((o) => o.external_id)).toEqual([
      "pf-first",
      "pf-second",
      "pf-third",
    ]);
    expect(listed.paging).toEqual({ total: 3, offset: 0, limit: 20 });
  });

  it("honors the status filter", async () => {
    const pending = await listOrders({ status: "pending" });
    expect(pending.result.map((o) => o.external_id)).toEqual(["pf-second"]);
    expect(pending.paging.total).toBe(1);
  });

  it("honors limit and offset", async () => {
    const page = await listOrders({ limit: "1", offset: "1" });
    expect(page.result.map((o) => o.external_id)).toEqual(["pf-second"]);
    expect(page.paging).toEqual({ total: 3, offset: 1, limit: 1 });
  });
});
