import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
interface SecSearchBody { hits: { total: { value: number }; hits: Array<{ _source: { file_date: string } }> }; }
async function searchSec(server: MockServicesServer, session: string, query: string): Promise<SecSearchBody> {
  const res = await fetch(`${server.url}/discovery/sec${query}`, { headers: { "x-mock-session": session, "user-agent": "MockTest test@example.com" } });
  expect(res.status).toBe(200);
  return (await res.json()) as SecSearchBody;
}
describe("SEC EDGAR discovery custom date range", () => {
  let server: MockServicesServer;
  beforeAll(async () => { server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) }); });
  afterAll(async () => { await server?.stop(true); });
  test("dateRange=custom with startdt and enddt keeps only filings inside the range", async () => {
    const body = await searchSec(server, "sec-date-range", "?q=nyc&forms=D&dateRange=custom&startdt=2026-11-15&enddt=2026-11-16");
    expect(body.hits.hits.map((h) => h._source.file_date)).toEqual(["2026-11-16", "2026-11-15"]);
    expect(body.hits.total.value).toBe(2);
    const empty = await searchSec(server, "sec-date-range-empty", "?q=nyc&forms=D&dateRange=custom&startdt=2026-11-01&enddt=2026-11-05");
    expect(empty.hits.hits).toEqual([]);
    expect(empty.hits.total.value).toBe(0);
  });
  test("without date parameters the full catalog page is unchanged", async () => {
    const body = await searchSec(server, "sec-no-date-range", "?q=nyc&forms=D");
    expect(body.hits.hits.map((h) => h._source.file_date)).toEqual(["2026-11-17","2026-11-16","2026-11-15","2026-11-14","2026-11-13","2026-11-12"]);
    expect(body.hits.total.value).toBe(6);
  });
});
