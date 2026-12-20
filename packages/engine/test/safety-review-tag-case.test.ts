import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { safetyReviewCleared } from "../src/packs/safety.ts";

const facet = (tags: string[], observedAt: number, provenance: Facet["provenance"] = "said"): Facet => ({
  id: `facet-${observedAt}-${tags.join("-")}`,
  memberId: "member-1",
  kind: "fact",
  value: "test",
  tags,
  scope: "agent_private",
  provenance,
  confidence: 1,
  observedAt,
});

describe("safetyReviewCleared", () => {
  test("a padded or mixed-case safety signal after a clear reopens the review", () => {
    const facets = [facet(["review:cleared"], 1000, "vouched"), facet([" Safety:Minor "], 2000)];
    expect(safetyReviewCleared(facets, 3000)).toBe(false);
  });

  test("a padded or mixed-case verification failure after a clear reopens the review", () => {
    const facets = [facet(["review:cleared"], 1000, "vouched"), facet([" Verify:Age:Fail "], 2000)];
    expect(safetyReviewCleared(facets, 3000)).toBe(false);
  });

  test("a clear after the signal still closes the review", () => {
    const facets = [facet([" Safety:Minor "], 1000), facet([" Review:Cleared "], 2000, "vouched")];
    expect(safetyReviewCleared(facets, 3000)).toBe(true);
  });
});
