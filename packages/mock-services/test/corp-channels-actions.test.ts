import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels actions", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("opt-in resumes, unknown action/channel refuse and fallback dedupes", async () => {
    await post("/mock/corp/channels/opt-out", { to: "+12125550199", action: "stop" });
    const resumed = await post("/mock/corp/channels/opt-out", { to: "+12125550199", action: "opt-in" });
    expect(((await resumed.json()) as { optedOut: boolean }).optedOut).toBe(false);
    expect((await post("/mock/corp/channels/opt-out", { to: "+12125550199", action: "banana" })).status).toBe(400);
    expect((await post("/mock/corp/channels/send", { to: "+12125550199", text: "hi", channel: "banana" })).status).toBe(400);
    const sent = await post("/mock/corp/channels/send", { to: "+12125550199", text: "hi", channel: "sms", fallbackOrder: ["sms", "sms"] });
    expect(sent.status).toBe(201);
    const msg = ((await sent.json()) as { message: { attemptedChannels: unknown[] } }).message;
    expect(msg.attemptedChannels).toHaveLength(1);
  });
});
