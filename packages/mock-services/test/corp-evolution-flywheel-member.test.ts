import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution flywheel member", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("duplicate and shredded members cannot register another key", async () => {
    const first = await post("/mock/corp/evolution/flywheel/keys", { keyId: "k1", memberId: " member-1 ", memberAge: 30 });
    expect(first.status).toBe(201);
    expect(((await first.json()) as { key: { memberId: string } }).key.memberId).toBe("member-1");
    expect((await post("/mock/corp/evolution/flywheel/keys", { keyId: "k2", memberId: "member-1", memberAge: 30 })).status).toBe(409);
    expect((await post("/mock/corp/evolution/flywheel/keys/k1/shred", {})).status).toBe(200);
    expect((await post("/mock/corp/evolution/flywheel/keys", { keyId: "k3", memberId: "member-1", memberAge: 30 })).status).toBe(410);
  });
});
