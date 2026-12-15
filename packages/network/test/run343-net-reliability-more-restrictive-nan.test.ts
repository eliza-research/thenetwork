import { describe, expect, test } from "vitest";
import { reliabilityEvidenceMoreRestrictive } from "../src/member-reliability.ts";

describe("net-reliability-more-restrictive-nan", () => {
  test("net-reliability-more-restrictive-nan", () => {
    const corrupt = { strikes: 2, completedSinceLastNoShow: Number.NaN } as never;
    const decayed = { strikes: 2, completedSinceLastNoShow: 99 } as never;
    expect(reliabilityEvidenceMoreRestrictive(corrupt, decayed)).toBe(true);
    expect(reliabilityEvidenceMoreRestrictive(decayed, corrupt)).toBe(false);
  });
});
