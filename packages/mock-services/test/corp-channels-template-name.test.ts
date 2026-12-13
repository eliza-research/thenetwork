import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels template name", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("nested template name is stored on the message", async () => {
    const sent = await post("/mock/corp/channels/whatsapp/messages", { to: "+12125550111", template: { name: " order_update " } });
    expect(sent.status).toBe(201);
    const msg = ((await sent.json()) as { message: { templateName?: string; body: string } }).message;
    expect(msg.templateName).toBe("order_update");
    expect(msg.body).toBe("[template:order_update]");
  });
});
