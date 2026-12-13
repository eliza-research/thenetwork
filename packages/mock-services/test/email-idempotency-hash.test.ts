import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("email idempotency hash", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("reordered keys replay and non-string recipients drop", async () => {
    const headers = { "idempotency-key": "run282-key" };
    const first = await post("/email/smtp/send", { to: ["person@example.test"], subject: "Hi", text: "Hello" }, headers);
    expect(first.status).toBe(200);
    const firstId = ((await first.json()) as { id: string }).id;
    const replay = await fetch(`${mock.url}/email/smtp/send`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: '{"text":"Hello","subject":"Hi","to":["person@example.test"]}' });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { id: string }).id).toBe(firstId);
    expect((await post("/email/smtp/send", { to: [null, 123, {}], subject: "Hi", text: "Hello" })).status).toBe(400);
  });
});
