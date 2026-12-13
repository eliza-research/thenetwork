import { describe, expect, it } from "vitest";
import { buildHnAlgoliaSearchPayload } from "../src/services/jobs-wire.ts";
const comment = (id: number) => ({ objectID: String(id), storyId: 1, storyTitle: "Who is hiring?", threadKind: "hiring", city: "nyc", title: "Role", commentText: "engineer", author: "a", url: "https://example.test", points: 5, createdAtMs: 1_700_000_000_000 });
describe("hn algolia pagination", () => {
  it("whole hitsPerPage, finite page and whole tag tokens", () => {
    const payload = buildHnAlgoliaSearchPayload([comment(1), comment(2), comment(3)] as never[], new URL("https://x.test/jobs/hn/api/v1/search?hitsPerPage=2.5&page=Infinity&tags=storytelling"));
    expect(payload.hitsPerPage).toBe(2);
    expect(payload.page).toBe(0);
    expect(payload.hits[0]).toHaveProperty("comment_text");
  });
});
