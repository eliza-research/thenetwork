import { describe, expect, test } from "vitest";
import { buildHnAlgoliaSearchPayload } from "../src/services/jobs-wire.ts";

describe("mock-hn-numericfilter-malformed", () => {
  test("mock-hn-numericfilter-malformed", () => {
    const comment = { objectID: "1", storyId: 1, storyTitle: "Who is hiring?", title: "t", commentText: "c", author: "a", city: "NYC", url: "http://x.test", points: 5, createdAtMs: 0, threadKind: "hiring" } as never;
    const payload = buildHnAlgoliaSearchPayload([comment], new URL("http://x.test/search?numericFilters=points%3E%3E3"));
    expect(payload.nbHits).toBe(0);
  });
});
