import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("corp channels numeric recipient", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("numeric opt-out and window recipients read as decimal strings", async () => {
    const out = await post("/mock/corp/channels/opt-out", { to: 12345, action: "stop" });
    expect(out.status).toBe(200);
    expect(((await out.json()) as { recipient: string }).recipient).toBe("12345");
    const win = await post("/mock/corp/channels/whatsapp/window", { recipient: 678 });
    expect(win.status).toBe(200);
    expect(((await win.json()) as { recipient: string }).recipient).toBe("678");
    expect((await post("/mock/corp/channels/opt-out", { to: 1.5 })).status).toBe(400);
  });
});
