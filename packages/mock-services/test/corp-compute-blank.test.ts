import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp compute pool blank fields", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("blank fields fall back, padded id reads and upper-case hash verifies", async () => {
    const created = await post("/mock/corp/compute-pool/batches", { tier: "cloud-gpu-fiat", contributorId: "   ", modelName: "  ", expectedToplocHash: "AB12CD" });
    expect(created.status).toBe(201);
    const batch = ((await created.json()) as { batch: { id: string; contributorId: string; modelName: string } }).batch;
    expect(batch.contributorId).toBe("contrib_anon");
    expect(batch.modelName).toBe("qwen3-32b-open");
    const got = await fetch(`${mock.url}/mock/corp/compute-pool/batches/${encodeURIComponent(` ${batch.id} `)}`);
    expect(got.status).toBe(200);
    const verified = await post(`/mock/corp/compute-pool/batches/${batch.id}/verify`, { toplocHash: "ab12cd" });
    expect(verified.status).toBe(200);
  });
});
