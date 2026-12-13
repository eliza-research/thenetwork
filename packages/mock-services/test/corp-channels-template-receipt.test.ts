import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels template and receipt", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("empty template does not bypass the window and read receipts cannot rewind", async () => {
    const empty = await post("/mock/corp/channels/whatsapp/messages", { to: "+12125550199", template: {} });
    expect(empty.status).toBe(400);
    const named = await post("/mock/corp/channels/whatsapp/messages", { to: "+12125550199", type: " template ", template: { name: " hello_world " } });
    expect(named.status).toBe(201);
    const sent = await post("/mock/corp/channels/sms/send", { to: "+12125550199", text: "hi" });
    const id = ((await sent.json()) as { message: { id: string } }).message.id;
    expect((await post(`/mock/corp/channels/messages/${id}/receipt`, { status: "read" })).status).toBe(200);
    expect((await post(`/mock/corp/channels/messages/${id}/receipt`, { status: "sent" })).status).toBe(409);
    expect((await post(`/mock/corp/channels/messages/${id}/receipt`, { status: "failed" })).status).toBe(409);
  });
});
