import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("email agentmail inbox", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("re-creating an inbox keeps the original and bearer casing reads", async () => {
    const first = await post("/email/agentmail/v0/inboxes", { username: " Maya ", display_name: "Maya" }, { authorization: "bearer test-key" });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { inbox_id: string; display_name: string };
    expect(firstBody.inbox_id).toBe("maya@agentmail.to");
    const second = await post("/email/agentmail/v0/inboxes", { username: "maya", display_name: "Other" }, { authorization: "bearer test-key" });
    const secondBody = (await second.json()) as { display_name: string };
    expect(secondBody.display_name).toBe("Maya");
  });
});
