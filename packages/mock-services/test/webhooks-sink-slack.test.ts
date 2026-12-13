import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("webhooks sink slack", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("format=Slack is Slack and empty text is not", async () => {
    const slack = await post("/ops/alert?format=Slack", { text: "hi", extra: 1 });
    expect(slack.headers.get("content-type")).toContain("text/plain");
    expect(await slack.text()).toBe("ok");
    const empty = await post("/ops/alert", { text: "   " });
    expect(empty.headers.get("content-type")).toContain("application/json");
  });
});
