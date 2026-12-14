import { describe, expect, test } from "vitest";
import { listTagsByFacet } from "../src/tags/ontology.ts";

describe("core-tag-facet-list-copy", () => {
  test("core-tag-facet-list-copy", () => {
    const list = listTagsByFacet("interest") as unknown[];
    const before = list.length;
    list.length = 0;
    expect(listTagsByFacet("interest").length).toBe(before);
    expect(before).toBeGreaterThan(0);
  });
});
