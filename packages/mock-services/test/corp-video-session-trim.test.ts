import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp video session trim", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("padded session id resolves on get and recording", async () => {
    const created = await post("/mock/corp/video-avatar/sessions", { disclosed: true });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { session: { id: string } }).session.id;
    const padded = encodeURIComponent(` ${id} `);
    expect((await fetch(`${mock.url}/mock/corp/video-avatar/sessions/${padded}`)).status).toBe(200);
    const rec = await post(`/mock/corp/video-avatar/sessions/${padded}/recording`, { recordingConsent: true });
    expect(rec.status).toBe(200);
    const started = ((await rec.json()) as { session: { recordingStartedAtMs: number } }).session.recordingStartedAtMs;
    const again = await post(`/mock/corp/video-avatar/sessions/${id}/recording`, { recordingConsent: true });
    expect(((await again.json()) as { session: { recordingStartedAtMs: number } }).session.recordingStartedAtMs).toBe(started);
  });
});
