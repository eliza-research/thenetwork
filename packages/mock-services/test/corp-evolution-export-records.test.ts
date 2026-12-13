import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution export records", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("non-object records are not counted as exported", async () => {
    const res = await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, records: [null, 42, "x", { age: 30 }] });
    expect(res.status).toBe(201);
    const body = await res.json() as { export: { includedRecordCount: number } };
    expect(body.export.includedRecordCount).toBe(1);
  });
});
