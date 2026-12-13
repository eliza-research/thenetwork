import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("dating feed and match", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("feed total counts all profiles and match reuses the live match", async () => {
    const feed = await fetch(`${mock.url}/dating/hinge/v1/feed?limit=1&excludeAdversarial=True`);
    expect(feed.status).toBe(200);
    const body = (await feed.json()) as { profiles: Array<{ id: string }>; total: number };
    expect(body.profiles).toHaveLength(1);
    expect(body.total).toBeGreaterThan(1);
    const profileId = body.profiles[0]!.id;
    const first = await post("/dating/hinge/v1/match", { profileId });
    const second = await post("/dating/hinge/v1/match", { profileId });
    const firstId = ((await first.json()) as { match: { id: string } }).match.id;
    const secondId = ((await second.json()) as { match: { id: string } }).match.id;
    expect(secondId).toBe(firstId);
    expect((await fetch(`${mock.url}/dating/bumble_bff/v1/feed`)).status).toBe(200);
  });
});
