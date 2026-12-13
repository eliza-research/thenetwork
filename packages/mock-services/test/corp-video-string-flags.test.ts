import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video string flags", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("string accredited and prior flags read as true", async () => {
    const created = await post("/mock/corp/video-avatar/sessions", { disclosed: true, offeringMode: "reg_d_506c", accreditedVerified: "true", priorSubstantiveRelationship: " true " });
    expect(created.status).toBe(201);
    const session = ((await created.json()) as { session: { priorSubstantiveRelationship: boolean } }).session;
    expect(session.priorSubstantiveRelationship).toBe(true);
  });
});
