import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels window and flags", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("string flags, future window and string fallback order read strictly", async () => {
    const sms = await post("/mock/corp/channels/sms/send", { to: "+12125550101", text: "hi", campaignVerified: "false" });
    expect(sms.status).toBe(400);
    expect(((await sms.json()) as { code: number }).code).toBe(30953);
    const wa = await post("/mock/corp/channels/whatsapp/messages", { to: "+12125550102", text: "hi", within24hWindow: "false" });
    expect(wa.status).toBe(400);
    const sent = await post("/mock/corp/channels/send", { to: "+12125550103", text: "hi", channel: "rcs", rcsCapable: "false", fallbackOrder: "sms,whatsapp" });
    expect(sent.status).toBe(201);
    const msg = ((await sent.json()) as { message: { deliveredChannel: string; fallbackChain: string[] } }).message;
    expect(msg.deliveredChannel).toBe("sms");
    expect(msg.fallbackChain).toEqual(["sms", "whatsapp"]);
  });
});
