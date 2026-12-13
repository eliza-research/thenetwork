import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("events ids and status", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("padded calendar id filters and fractional limit floors", async () => {
    const created = await post("/events/luma/v1/events/create", { name: " Gathering ", calendar_api_id: " cal_trim " });
    expect(created.status).toBe(201);
    const list = (await (await fetch(`${mock.url}/events/luma/v1/events/list?calendar_api_id=${encodeURIComponent(" cal_trim ")}&pagination_limit=1.9`)).json()) as { entries: unknown[] };
    expect(list.entries).toHaveLength(1);
  });
});
