import { describe, expect, it } from "vitest";
import { buildHnAlgoliaSearchPayload } from "./jobs-wire.ts";

describe("HN Algolia twin paging", () => {
  it("an infinite page is the first page and hitsPerPage is a whole number", () => {
    const p = buildHnAlgoliaSearchPayload([], new URL("http://x/search?page=Infinity&hitsPerPage=2.5"));
    expect(p.page).toBe(0);
    expect(p.hitsPerPage).toBe(2);
  });
});
