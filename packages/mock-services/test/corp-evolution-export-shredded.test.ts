import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution export shredded", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("string failOnShredded aborts and excluded keys dedupe", async () => {
    await post("/mock/corp/evolution/flywheel/keys", { keyId: "k1", memberId: "member-1", memberAge: 30 });
    await post("/mock/corp/evolution/flywheel/keys/k1/shred", {});
    const records = [{ keyId: "k1", age: 30 }, { keyId: " k1 ", age: 31 }, { age: 32 }];
    expect((await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, records, failOnShredded: "true" })).status).toBe(410);
    const ok = await post("/mock/corp/evolution/flywheel/export", { epsilon: 0.5, records });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { excludedShreddedKeyIds: string[] }).excludedShreddedKeyIds).toEqual(["k1"]);
  });
});
