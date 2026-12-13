import { describe, expect, test } from "vitest";
import { listTagsByFacet } from "../src/tags/index.ts";
describe("listTagsByFacet copy", () => {
  test("mutating the returned list does not shrink the ontology", () => {
    const first = listTagsByFacet("interest");
    const count = first.length;
    expect(count).toBeGreaterThan(0);
    (first as unknown[]).length = 0;
    expect(listTagsByFacet("interest")).toHaveLength(count);
  });
});
