import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("age assurance birthdate fallback", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("invalid birth date plus claimed adult band refuses", async () => {
    const bad = await post("/mock/age-assurance/attest", { subjectId: "s1", claimedBirthDate: "not-a-date", claimedAgeBand: "adult_18_plus" });
    expect(bad.status).toBe(400);
    const ok = await post("/mock/age-assurance/attest", { subjectId: "s1", claimedAgeBand: "adult_18_plus" });
    expect(ok.status).toBe(201);
  });
});
