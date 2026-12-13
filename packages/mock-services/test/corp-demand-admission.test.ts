import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp demand admission", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("utility above 100 refuses and a string age cannot fill", async () => {
    expect((await post("/mock/corp/demand-exchange/admissions", { expectedUtility: 150 })).status).toBe(422);
    const admitted = await post("/mock/corp/demand-exchange/admissions", { expectedUtility: 90, slotKey: "  ", category: " " });
    expect(admitted.status).toBe(201);
    const admission = ((await admitted.json()) as { admission: { id: string; category: string } }).admission;
    expect(admission.category).toBe("local_venue");
    expect((await post("/mock/corp/demand-exchange/fills", { admissionId: admission.id, memberAge: "12" })).status).toBe(403);
  });
});
