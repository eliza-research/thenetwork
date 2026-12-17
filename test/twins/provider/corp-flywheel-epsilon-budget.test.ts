import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("corp flywheel DP epsilon budget", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("does not round sub-hundredth epsilon down before comparing", async () => {
    const res = await fetch(`${mock.url}/mock/corp/evolution/flywheel/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ epsilon: 2.0049, recordCount: 10 }),
    });
    const json = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(400);
    expect(json.code).toBe("DP_EPSILON_EXCEEDED");
  });

  it("bounds cumulative epsilon across exports at 2.00", async () => {
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const base = "/mock/corp/evolution/flywheel/export";

    const first = await post(base, { epsilon: 1.5, recordCount: 10 });
    expect(first.status).toBe(201);

    const overBudget = await post(base, { epsilon: 1.5, recordCount: 10 });
    expect(overBudget.status).toBe(400);
    expect(overBudget.json.code).toBe("DP_EPSILON_EXCEEDED");

    const exactRest = await post(base, { epsilon: 0.5, recordCount: 10 });
    expect(exactRest.status).toBe(201);

    const drained = await post(base, { epsilon: 0.01, recordCount: 10 });
    expect(drained.status).toBe(400);
    expect(drained.json.code).toBe("DP_EPSILON_EXCEEDED");
  });

});
