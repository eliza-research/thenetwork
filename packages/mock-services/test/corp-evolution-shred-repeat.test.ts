import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp evolution shred repeat", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("second shred keeps the first shred time", async () => {
    const created = await post("/mock/corp/evolution/flywheel/keys", { keyId: "k-repeat", memberAge: 30 });
    expect(created.status).toBe(201);
    const first = await post("/mock/corp/evolution/flywheel/keys/k-repeat/shred", {});
    const firstAt = ((await first.json()) as { key: { shreddedAtMs: number } }).key.shreddedAtMs;
    const second = await post("/mock/corp/evolution/flywheel/keys/k-repeat/shred", {});
    expect(second.status).toBe(200);
    expect(((await second.json()) as { key: { shreddedAtMs: number } }).key.shreddedAtMs).toBe(firstAt);
  });
});
