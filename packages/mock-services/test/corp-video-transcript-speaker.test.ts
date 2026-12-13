import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video transcript speaker", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("participant spelling records the participant and unknown refuses", async () => {
    const created = await post("/mock/corp/video-avatar/sessions", { disclosed: true, counterpartyAge: 30 });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { session: { id: string } }).session.id;
    const line = await post(`/mock/corp/video-avatar/sessions/${id}/transcript`, { speaker: " Participant ", text: "hello" });
    expect(line.status).toBe(201);
    expect(((await line.json()) as { entry: { speaker: string } }).entry.speaker).toBe("participant");
    expect((await post(`/mock/corp/video-avatar/sessions/${id}/transcript`, { speaker: "human", text: "hello" })).status).toBe(400);
  });
});
