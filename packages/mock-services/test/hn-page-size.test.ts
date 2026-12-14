import { describe, expect, test } from "vitest";
import { buildHnAlgoliaSearchPayload } from "../src/services/jobs-wire.ts";
import type { SeedHnComment } from "../src/seeds/types.ts";

const comments: SeedHnComment[] = Array.from({ length: 10 }, (_, i) => ({
  objectID: String(i), storyId: i, storyTitle: "Ask HN: Who is hiring?", threadKind: "hiring",
  city: "nyc", author: "whoishiring", title: "", commentText: "", url: "", points: 1, createdAtMs: i,
}));
const payload = (qs: string) => buildHnAlgoliaSearchPayload(comments, new URL(`https://hn.example/api/v1/search?${qs}`));

describe("buildHnAlgoliaSearchPayload page size", () => {
  test("a fractional page size is a whole number of hits on every page", () => {
    const first = payload("query=hiring&hitsPerPage=2.5&page=0");
    const second = payload("query=hiring&hitsPerPage=2.5&page=1");
    expect(first.hitsPerPage).toBe(2);
    expect(first.hits).toHaveLength(2);
    expect(second.hits).toHaveLength(2);
    expect(second.hits.map(h => h.objectID)).not.toEqual(first.hits.map(h => h.objectID));
  });

  test("whole page sizes and defaults are unchanged", () => {
    expect(payload("query=hiring&hitsPerPage=3").hits).toHaveLength(3);
    expect(payload("query=hiring").hitsPerPage).toBe(10);
    expect(payload("query=hiring&hitsPerPage=0").hitsPerPage).toBe(10);
  });
});
