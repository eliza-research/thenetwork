import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("blooio ids", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("trims media/chat ids and refuses blank content", async () => {
    const auth = { authorization: "Bearer test-key" };
    const put = await fetch(`${mock.url}/blooio/media/${encodeURIComponent(" m1 ")}`, { method: "PUT", body: "bytes" });
    expect(put.status).toBe(201);
    expect(((await put.json()) as { id: string }).id).toBe("m1");
    const got = await fetch(`${mock.url}/blooio/media/m1`);
    expect(got.status).toBe(200);
    const blank = await post("/blooio/v4/messages", { to: " +12125550101 ", text: "   ", attachments: ["  "] }, auth);
    expect(blank.status).toBe(400);
    const sent = await post("/blooio/v4/messages", { to: " +12125550101 ", text: "hi", attachments: [" a1 ", "a1", ""] }, auth);
    expect(sent.status).toBe(201);
    const receipt = (await sent.json()) as { data: { id: string; chat_id: string; to: string } };
    expect(receipt.data.to).toBe("+12125550101");
    const status = await fetch(`${mock.url}/blooio/v4/chats/${encodeURIComponent(" +12125550101 ")}/messages/${encodeURIComponent(` ${receipt.data.id} `)}/status`, { headers: auth });
    expect(status.status).toBe(200);
  });
});
