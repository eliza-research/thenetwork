import { describe, expect, test } from "vitest";
import { SPEC_TO_TAG_FACET, TAG_FACET_SLUGS, TAG_FACET_TO_SPEC, TAG_LANE_TO_SPEC } from "../src/tags/ontology.ts";

describe("tag facet maps freeze", () => {
  test("the facet slugs and spec maps are frozen", () => {
    for (const table of [TAG_FACET_SLUGS, TAG_FACET_TO_SPEC, SPEC_TO_TAG_FACET, TAG_LANE_TO_SPEC]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(() => (TAG_FACET_TO_SPEC as Record<string, string>).ethnicity = "FacetInterest").toThrow();
    expect(TAG_FACET_TO_SPEC.ethnicity).toBe("FacetEthnicity");
    expect(TAG_LANE_TO_SPEC.Date).toBe("TagDate");
  });
});
