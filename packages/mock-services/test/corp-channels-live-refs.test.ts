import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels live references", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("mutating a listed message does not rewrite stored state", async () => {
    const sent = await post("/mock/corp/channels/rcs/send", { to: "+12125550104", text: "hi", richCard: { title: "Original" } });
    expect(sent.status).toBe(201);
    const list = await fetch(`${mock.url}/mock/corp/channels/messages`);
    const first = ((await list.json()) as { messages: Array<{ richCard: { title: string } }> }).messages[0]!;
    first.richCard.title = "Mutated";
    const again = await fetch(`${mock.url}/mock/corp/channels/messages`);
    const reread = ((await again.json()) as { messages: Array<{ richCard: { title: string } }> }).messages[0]!;
    expect(reread.richCard.title).toBe("Original");
  });
});
