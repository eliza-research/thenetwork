import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution flywheel age", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("string and NaN ages cannot enrol or export", async () => {
    expect((await post("/mock/corp/evolution/flywheel/keys", { memberAge: "12" })).status).toBe(403);
    const key = await post("/mock/corp/evolution/flywheel/keys", { memberAge: 30, memberId: "  " });
    expect(key.status).toBe(201);
    expect(((await key.json()) as { key: { memberId: string } }).key.memberId).toBe("adult_member");
    expect((await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, records: [{ age: "12" }] })).status).toBe(403);
  });
});
