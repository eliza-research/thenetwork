import { describe, expect, it } from "vitest";
import { buildHnAlgoliaSearchPayload } from "../src/services/jobs-wire.ts";
import type { SeedHnComment } from "../src/seeds/types.ts";

function comment(objectID: string, points: number, createdAtMs: number): SeedHnComment {
  return {
    objectID,
    storyId: 43001000,
    storyTitle: "Ask HN: Who is hiring? (December 2026)",
    threadKind: "hiring",
    city: "nyc",
    author: `author_${objectID}`,
    title: "Role | NYC",
    commentText: "Role | New York, NY",
    url: `https://news.ycombinator.com/item?id=${objectID}`,
    points,
    createdAtMs,
  };
}

describe("HN story search points", () => {
  it("derives story points from the highest-point comment, not the first one seen", () => {
    const url = new URL("http://mock.local/jobs/hn/api/v1/search?tags=story");
    const payload = buildHnAlgoliaSearchPayload(
      [comment("43001901", 68, 1_000), comment("43001903", 81, 2_000), comment("43001905", 49, 3_000)],
      url,
    );
    expect(payload.nbHits).toBe(1);
    expect(payload.hits[0]?.points).toBe(810);
    expect(payload.hits[0]?.num_comments).toBe(3);
  });

  it("keeps the 100-point floor when every comment is below it", () => {
    const url = new URL("http://mock.local/jobs/hn/api/v1/search?tags=story");
    const payload = buildHnAlgoliaSearchPayload(
      [comment("43001901", 3, 1_000), comment("43001903", 9, 2_000)],
      url,
    );
    expect(payload.hits[0]?.points).toBe(100);
  });
});
