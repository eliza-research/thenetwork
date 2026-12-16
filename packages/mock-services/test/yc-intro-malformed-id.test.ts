import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("YC intro action with a malformed id", () => {
  let mock: MockServicesServer;
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(Date.UTC(2026, 10, 1)), seed: 42 });
  });
  afterAll(async () => { await mock.stop(true); });

  it("a malformed percent-encoded intro id is intro_not_found, not a throw", async () => {
    const res = await fetch(`${mock.url}/jobs/yc/intros/%E0%A4%A/accept`, { method: "POST" });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok?: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("intro_not_found");
  });
});
