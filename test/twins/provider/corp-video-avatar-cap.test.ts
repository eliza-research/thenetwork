import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("corp video-avatar per-call budget cap", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("honors a requested cap below the per-minute rate instead of raising it", async () => {
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const base = "/mock/corp/video-avatar";

    const created = await post(`${base}/sessions`, {
      provider: "simli",
      purpose: "sales",
      disclosed: true,
      perMinuteCostCents: 500,
      maxCallCostCents: 100,
    });
    expect(created.status).toBe(201);
    const session = created.json.session as Record<string, unknown>;
    expect(session.perMinuteCostCents).toBe(500);
    expect(session.maxCallCostCents).toBe(100);

    const metered = await post(`${base}/sessions/${String(session.id)}/meter`, { minutes: 1 });
    expect(metered.status).toBe(402);
    expect(metered.json.code).toBe("CALL_BUDGET_CAP_EXCEEDED");
    expect(metered.json.maxCallCostCents).toBe(100);

    const ended = await post(`${base}/sessions/${String(session.id)}/end`, { minutes: 1 });
    expect(ended.status).toBe(200);
    expect((ended.json.session as Record<string, unknown>).meteredCostCents).toBe(100);
  });
});
