import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("dating direction and limit", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("unknown direction refuses, fractional limit returns one, autoReply false string stays off", async () => {
    const feed = await fetch(`${mock.url}/dating/hinge/v1/feed?limit=0.5`);
    const feedBody = (await feed.json()) as { profiles: Array<{ id: string }> };
    expect(feedBody.profiles).toHaveLength(1);
    const profileId = feedBody.profiles[0]!.id;
    expect((await post("/dating/hinge/v1/like", { profileId, direction: "banana" })).status).toBe(400);
    const match = await post("/dating/hinge/v1/match", { profileId });
    const matchId = ((await match.json()) as { match: { id: string } }).match.id;
    const msg = await post(`/dating/hinge/v1/matches/${matchId}/messages`, { text: "hello", autoReply: "False" });
    expect(msg.status).toBe(201);
    expect(((await msg.json()) as { reply: unknown }).reply).toBeNull();
  });
});
