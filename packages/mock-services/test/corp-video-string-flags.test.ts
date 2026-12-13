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
  it("string disclosure and consent create a recording session, string false refuses", async () => {
    const created = await post("/mock/corp/video-avatar/sessions", {
      disclosed: "true", recordingRequested: "true", recordingConsent: " TRUE ", counterpartyAge: 30,
    });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { session: { recordingActive: boolean } }).session.recordingActive).toBe(true);
    expect((await post("/mock/corp/video-avatar/sessions", { disclosed: "false", counterpartyAge: 30 })).status).toBe(403);
    expect((await post("/mock/corp/video-avatar/sessions", {
      disclosed: true, recordingRequested: true, recordingConsent: "false", counterpartyAge: 30,
    })).status).toBe(403);
  });
});
