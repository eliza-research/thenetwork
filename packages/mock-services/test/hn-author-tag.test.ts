import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
type HnPayload = { nbHits: number; hits: Array<{ author: string; _tags: string[] }> };
async function searchHn(server: MockServicesServer, session: string, query: string): Promise<HnPayload> {
  const res = await fetch(`${server.url}/discovery/hn/api/v1/search${query}`, { headers: { "x-mock-session": session } });
  expect(res.status).toBe(200);
  return (await res.json()) as HnPayload;
}
describe("HN Algolia twin author tag", () => {
  let server: MockServicesServer;
  beforeAll(async () => { server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) }); });
  afterAll(async () => { await server?.stop(true); });
  test("tags=author_<username> returns only that author", async () => {
    const session = "hn-author-tag";
    const seedRes = await fetch(`${server.url}/_mock/seed`, { method: "POST", headers: { "content-type": "application/json", "x-mock-session": session }, body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }) });
    expect(seedRes.status).toBe(200);
    const byAuthor = await searchHn(server, session, "?tags=author_nyc_showhn_1&hitsPerPage=50");
    expect(byAuthor.hits.length).toBeGreaterThan(0);
    expect(byAuthor.hits.every((hit) => hit.author === "nyc_showhn_1")).toBe(true);
    expect(byAuthor.nbHits).toBe(byAuthor.hits.length);
    const storiesByAuthor = await searchHn(server, session, "?tags=story,author_sf_showhn_1&hitsPerPage=50");
    expect(storiesByAuthor.hits.length).toBeGreaterThan(0);
    expect(storiesByAuthor.hits.every((hit) => hit.author === "sf_showhn_1")).toBe(true);
    const unknown = await searchHn(server, session, "?tags=author_no_such_user_xyz&hitsPerPage=50");
    expect(unknown.hits).toEqual([]);
    expect(unknown.nbHits).toBe(0);
  });
});
