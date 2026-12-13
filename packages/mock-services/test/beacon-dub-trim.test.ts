import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("beacon and dub trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("padded dub key cannot bypass the duplicate check and beacon filters match", async () => {
    const first = await post("/ops/dub/links", { url: " https://ntwrk.party/first ", key: " qr-trim " });
    expect(first.status).toBe(200);
    const dup = await post("/ops/dub/links", { url: "https://example.com/hijack", key: "qr-trim" });
    expect(dup.status).toBe(409);
    await post("/beacon/v1/events", { brand: " NTWRK ", city: " NYC ", event: " Page_View ", utmCampaign: " launch " });
    const q = (await (await fetch(`${mock.url}/beacon/v1/query?brand=ntwrk&city=nyc&event=page_view&utmCampaign=launch&limit=1.9`)).json()) as { total: number; events: unknown[] };
    expect(q.total).toBe(1);
    expect(q.events).toHaveLength(1);
  });
});
