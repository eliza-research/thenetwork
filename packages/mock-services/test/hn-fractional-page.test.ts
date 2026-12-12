import { describe, expect, it } from "vitest";
import { buildHnAlgoliaSearchPayload } from "../src/services/jobs-wire.ts";

const comments = Array.from({ length: 6 }, (_, i) => ({
  objectID: String(100 + i), storyId: 42, storyTitle: "Ask HN: Who is hiring?",
  threadKind: "hiring", createdAtMs: 1_700_000_000_000 + i * 1000, points: 100 - i,
  city: "nyc", title: `Role ${i}`, commentText: "hiring", author: "whoishiring",
  url: "https://news.ycombinator.com/item?id=42",
}));

describe("HN Algolia fractional page size", () => {
  it("pages partition hits with an integer hitsPerPage", () => {
    const page1 = buildHnAlgoliaSearchPayload(comments as never,
      new URL("http://mock/jobs/hn/api/v1/search?tags=comment&hitsPerPage=2.5&page=1"));
    expect(page1.hitsPerPage).toBe(2);
    expect(page1.nbPages).toBe(3);
    expect(page1.hits.map(h => h.objectID)).toEqual(["102", "103"]);
  });
  it("a non-finite page is page 0", () => {
    const payload = buildHnAlgoliaSearchPayload(comments as never,
      new URL("http://mock/jobs/hn/api/v1/search?tags=comment&hitsPerPage=2&page=1e999"));
    expect(payload.page).toBe(0);
    expect(payload.hits.map(h => h.objectID)).toEqual(["100", "101"]);
  });
});
