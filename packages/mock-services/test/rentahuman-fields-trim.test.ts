import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("rentahuman fields", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("refuses a blank webhook url and trims bounty city", async () => {
    const blank = await post("/ops/rentahuman/webhooks/register", { url: "   " });
    expect(blank.status).toBe(400);
    const hook = await post("/ops/rentahuman/webhooks/register", { url: " https://example.com/hook ", id: " wh1 ", events: [" bounty.created ", "bounty.created", ""] });
    expect(hook.status).toBe(201);
    expect(((await hook.json()) as { id: string }).id).toBe("wh1");
    const created = await post("/ops/rentahuman/bounties", { title: " Task ", city: " NYC ", budgetCents: 5000 });
    expect(created.status).toBe(201);
    const list = (await (await fetch(`${mock.url}/ops/rentahuman/bounties?city=nyc&limit=1.9`)).json()) as { bounties: Array<{ title: string }> };
    expect(list.bounties).toHaveLength(1);
    expect(list.bounties[0]!.title).toBe("Task");
  });
});
