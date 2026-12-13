import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("apollo domains and bulk", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("normalises domains and charges a duplicated bulk person once", async () => {
    const key = { "x-api-key": "test-key" };
    const org = (await (await post("/apollo/organizations/enrich", { domain: "https://www.Example.com/path" }, key)).json()) as { organization: { primary_domain: string } };
    expect(org.organization.primary_domain).toBe("example.com");
    const first = (await (await post("/apollo/people/match", { first_name: "Maya", domain: "https://Example.com/" }, key)).json()) as { person: { id: string } };
    const bulk = (await (await post("/apollo/people/bulk_match", { details: [{ id: first.person.id }, { id: ` ${first.person.id} ` }] }, key)).json()) as { credits_consumed: number; matches: unknown[] };
    expect(bulk.matches).toHaveLength(2);
    expect(bulk.credits_consumed).toBe(1);
    const bad = await post("/apollo/people/match", { id: "p1" }, { "x-api-key": "INVALID_x" });
    expect(bad.status).toBe(401);
  });
});
