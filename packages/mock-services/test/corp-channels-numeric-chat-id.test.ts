import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels numeric chat id", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("a numeric Telegram chat_id sends and a fractional one refuses", async () => {
    const sent = await post("/mock/corp/channels/telegram/send", { chat_id: 12345, text: "hi" });
    expect(sent.status).toBe(201);
    const body = (await sent.json()) as { message: { to: string }; result: { chat: { id: string } } };
    expect(body.message.to).toBe("12345");
    expect(body.result.chat.id).toBe("12345");
    expect((await post("/mock/corp/channels/telegram/send", { chat_id: 1.5, text: "hi" })).status).toBe(400);
  });
});
