import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { safetyReviewCleared } from "../src/packs/safety.ts";

const facet = (tags: string[], observedAt?: number, provenance: Facet["provenance"] = "inferred"): Facet => ({
  id: "f", memberId: "m", kind: "fact", value: "", tags, scope: "agent_private",
  provenance, confidence: 1, observedAt,
});
const clear = facet(["review:cleared"], 50, "vouched");

describe("safetyReviewCleared with a malformed signal time", () => {
  test("a NaN-dated signal does not let an earlier clear close the review", () => {
    expect(safetyReviewCleared([facet(["safety:minor"], Number.NaN), clear], 200)).toBe(false);
  });

  test("a NaN-dated signal does not poison a valid later signal", () => {
    expect(safetyReviewCleared([
      facet(["safety:minor"], 100),
      facet(["verify:age:fail"], Number.NaN),
      clear,
    ], 200)).toBe(false);
  });

  test("a clear after the signal still clears", () => {
    expect(safetyReviewCleared([facet(["safety:minor"], 40), clear], 200)).toBe(true);
  });
});
