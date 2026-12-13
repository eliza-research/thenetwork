import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels receipt regression", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("a late sent receipt does not regress a read message", async () => {
    const sent = await post("/mock/corp/channels/sms/send", { to: "+12125550112", text: "hi" });
    const id = ((await sent.json()) as { message: { id: string } }).message.id;
    expect((await post(`/mock/corp/channels/messages/${id}/receipt`, { status: "read" })).status).toBe(200);
    expect((await post(`/mock/corp/channels/messages/${id}/receipt`, { status: "sent" })).status).toBe(409);
    const list = await (await fetch(`${mock.url}/mock/corp/channels/messages`)).json() as { messages: Array<{ status: string }> };
    expect(list.messages[0]?.status).toBe("read");
  });
});
