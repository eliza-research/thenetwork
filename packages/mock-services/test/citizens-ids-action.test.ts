import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("citizen ids and action", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("padded citizen id resolves and list limit floors", async () => {
    const list = (await (await fetch(`${mock.url}/_mock/citizens?limit=1.9`)).json()) as { citizens: Array<{ citizenId: string }> };
    expect(list.citizens).toHaveLength(1);
    const cid = list.citizens[0]!.citizenId;
    const got = await fetch(`${mock.url}/_mock/citizens/${encodeURIComponent(` ${cid} `)}`);
    expect(got.status).toBe(200);
    const bad = await post(`/_mock/citizens/${encodeURIComponent(` ${cid} `)}/trigger`, { action: " not_a_real_action " });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_action");
  });
});
