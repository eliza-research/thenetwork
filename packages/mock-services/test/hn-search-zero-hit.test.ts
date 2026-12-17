import { describe, expect, test } from "vitest";
import { buildHnAlgoliaSearchPayload } from "../src/services/jobs-wire.ts";
import type { SeedHnComment } from "../src/seeds/types.ts";

const comment: SeedHnComment = {
  objectID: "41000001",
  storyId: 41000000,
  storyTitle: "Ask HN: Who is hiring? (December 2026)",
  threadKind: "hiring",
  city: "nyc",
  author: "whoishiring",
  title: "Acme | Backend Engineer | NYC",
  commentText: "Acme is hiring a backend engineer in New York.",
  url: "https://news.ycombinator.com/item?id=41000001",
  points: 5,
  createdAtMs: Date.UTC(2026, 11, 1),
};

describe("HN Algolia twin search", () => {
  test("a query matching no comment returns zero hits, not the whole pool", () => {
    const payload = buildHnAlgoliaSearchPayload(
      [comment],
      new URL("https://hn.algolia.com/api/v1/search?query=zzqqxxyy&tags=comment"),
    );
    expect(payload.nbHits).toBe(0);
    expect(payload.hits).toEqual([]);
  });

  test("a story query matching no story returns zero hits, not every story", () => {
    const payload = buildHnAlgoliaSearchPayload(
      [comment],
      new URL("https://hn.algolia.com/api/v1/search?query=hiring+zzqqxxyy&tags=story"),
    );
    expect(payload.nbHits).toBe(0);
    expect(payload.hits).toEqual([]);
  });

  test("a matching query still returns its hits", () => {
    const payload = buildHnAlgoliaSearchPayload(
      [comment],
      new URL("https://hn.algolia.com/api/v1/search?query=backend&tags=comment"),
    );
    expect(payload.nbHits).toBe(1);
    expect(payload.hits).toHaveLength(1);
  });
});
