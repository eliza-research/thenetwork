import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("age assurance casing", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("attests with differently-cased method and band", async () => {
    const res = await post("/mock/age-assurance/attest", { subjectId: "subj1", method: " Yoti_Kid_Zero_Storage ", claimedAgeBand: " Adult_18_Plus " });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: { method: string; ageBand: string } };
    expect(body.token.method).toBe("yoti_kid_zero_storage");
    expect(body.token.ageBand).toBe("adult_18_plus");
  });
});
