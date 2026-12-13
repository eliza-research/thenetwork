import { describe, expect, test } from "vitest";
import { recordReliabilityChange, reliabilityEvidenceMoreRestrictive } from "../src/member-reliability.ts";
describe("reliability count guards", () => {
  test("NaN completed count does not poison comparisons or recording", () => {
    const a = { noShows: 1, completedSinceLastNoShow: Number.NaN };
    const b = { noShows: 0, completedSinceLastNoShow: 0 };
    expect(reliabilityEvidenceMoreRestrictive(a, b)).toBe(true);
    expect(recordReliabilityChange(a, "clean_attendance").completedSinceLastNoShow).toBe(1);
    expect(recordReliabilityChange({ noShows: 0.5, completedSinceLastNoShow: 0 }, "confirmed_no_show").noShows).toBe(2);
  });
});
