import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp channels opt-out action", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses an unknown opt-out action instead of recording a STOP", async () => {
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}/mock/corp/channels/opt-out`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const optedOut = async () => {
      const res = await fetch(`${mock.url}/mock/corp/channels/opt-outs`);
      const json = (await res.json()) as { optOuts: string[] };
      return json.optOuts;
    };

    const typo = await post({ to: "+12125550101", action: "strat" });
    expect(typo.status).toBe(400);
    expect(typo.json.code).toBe("INVALID_OPT_OUT_ACTION");
    expect(await optedOut()).not.toContain("+12125550101");

    const stop = await post({ to: "+12125550101", action: "stop" });
    expect(stop.status).toBe(200);
    expect(stop.json.optedOut).toBe(true);
    expect(await optedOut()).toContain("+12125550101");

    const start = await post({ to: "+12125550101", action: "start" });
    expect(start.status).toBe(200);
    expect(start.json.optedOut).toBe(false);
    expect(await optedOut()).not.toContain("+12125550101");
  });
});
