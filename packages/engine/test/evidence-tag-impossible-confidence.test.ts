import { describe, expect, test } from "vitest";
import { evidenceTag } from "../src/judgeCommon.ts";

const facet = (confidence: number, observedAt?: number) =>
  ({ provenance: "gmail", source: "gmail", confidence, observedAt }) as never;

describe("evidenceTag impossible confidence", () => {
  test("a non-finite or out-of-range confidence is clamped and marked a hypothesis", () => {
    expect(evidenceTag(facet(Number.NaN), 1_700_000_000_000)).toContain("conf 0");
    expect(evidenceTag(facet(Number.NaN), 1_700_000_000_000)).toContain("HYPOTHESIS");
    expect(evidenceTag(facet(1.5), 1_700_000_000_000)).toContain("conf 1");
    expect(evidenceTag(facet(-0.5), 1_700_000_000_000)).toContain("conf 0");
  });

  test("an unreadable observation time prints no age, and ordinary confidence is unchanged", () => {
    expect(evidenceTag(facet(0.55, Number.NaN), 1_700_000_000_000)).not.toContain("NaN");
    expect(evidenceTag(facet(0.55), 1_700_000_000_000)).toContain("conf 0.55");
  });
});
