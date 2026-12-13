import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("dating ids and direction", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("padded ids resolve and a padded Pass passes", async () => {
    const feed = (await (await fetch(`${mock.url}/dating/hinge/v1/feed?city=nyc`)).json()) as { profiles: Array<{ id: string }> };
    const profileId = feed.profiles[0]!.id;
    const pass = await post("/dating/hinge/v1/like", { profileId: ` ${profileId} `, direction: " Pass " });
    expect(pass.status).toBe(200);
    expect(((await pass.json()) as { action: string }).action).toBe("passed");
    const match = await post("/dating/hinge/v1/match", { profileId: ` ${profileId} ` });
    expect(match.status).toBe(201);
    const matchId = ((await match.json()) as { match: { id: string } }).match.id;
    const unmatch = await post(`/dating/hinge/v1/matches/${encodeURIComponent(` ${matchId} `)}/unmatch`, {});
    expect(unmatch.status).toBe(200);
  });
});
