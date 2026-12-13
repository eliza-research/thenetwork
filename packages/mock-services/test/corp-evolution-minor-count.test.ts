import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution minor count", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fractional minor and record counts refuse", async () => {
    expect((await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, minorRecordCount: 0.5 })).status).toBe(403);
    expect((await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, records: [{ isMinor: "true", age: 30 }] })).status).toBe(403);
    expect((await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, recordCount: 2.9 })).status).toBe(400);
    expect((await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, recordCount: 3 })).status).toBe(201);
  });
});
