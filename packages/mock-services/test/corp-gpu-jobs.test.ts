import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp gpu jobs", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("fiat-usd reads as fiat, unknown kind refuses and blank model falls back", async () => {
    expect((await post("/mock/corp/gpu/jobs", { billingRail: "fiat-usd", kind: "banana" })).status).toBe(400);
    const created = await post("/mock/corp/gpu/jobs", { billingRail: "fiat-usd", modelName: "  ", gpuType: " " });
    expect(created.status).toBe(201);
    const job = ((await created.json()) as { job: { id: string; modelName: string; gpuType: string } }).job;
    expect(job.modelName).toBe("qwen3-32b-open");
    expect(job.gpuType).toBe("H100-80GB");
    const got = await fetch(`${mock.url}/mock/corp/gpu/jobs/${encodeURIComponent(` ${job.id} `)}`);
    expect(got.status).toBe(200);
  });
});
