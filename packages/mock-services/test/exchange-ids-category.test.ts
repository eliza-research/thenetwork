import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("exchange ids and category", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  it("padded category and clCode match the list filters", async () => {
    const created = await post("/exchange/craigslist/nyc/post", { title: " Gig ", category: " Gigs ", clCode: " CPG ", priceCents: 1234.6 });
    expect(created.status).toBeLessThan(300);
    const list = (await (await fetch(`${mock.url}/exchange/craigslist/nyc/gigs`)).json()) as { listings: Array<{ title: string; priceCents: number }> };
    const mine = list.listings.find((l) => l.title === "Gig");
    expect(mine?.priceCents).toBe(1235);
  });
});
