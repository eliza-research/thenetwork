import { describe, expect, test } from "vitest";
import { reliabilityEvidenceMoreRestrictive } from "../src/member-reliability.ts";

describe("reliabilityEvidenceMoreRestrictive clean-attendance sanitization", () => {
  test("a non-finite clean-attendance count reads as zero, like the tier calculation", () => {
    const nanCleans = { noShows: 0, completedSinceLastNoShow: Number.NaN, strikes: 2 };
    const infiniteCleans = { noShows: 0, completedSinceLastNoShow: Number.POSITIVE_INFINITY, strikes: 2 };
    const clean = { noShows: 0, completedSinceLastNoShow: 0, strikes: 0 };
    const sameStrikes = { noShows: 0, completedSinceLastNoShow: 0, strikes: 2 };

    expect(reliabilityEvidenceMoreRestrictive(nanCleans, clean)).toBe(true);
    expect(reliabilityEvidenceMoreRestrictive(clean, nanCleans)).toBe(false);
    expect(reliabilityEvidenceMoreRestrictive(infiniteCleans, clean)).toBe(true);
    expect(reliabilityEvidenceMoreRestrictive(infiniteCleans, sameStrikes)).toBe(false);
    expect(reliabilityEvidenceMoreRestrictive(sameStrikes, infiniteCleans)).toBe(false);
  });

  test("a fractional clean-attendance count rounds the same way as the tier calculation", () => {
    const decayed = { noShows: 0, completedSinceLastNoShow: 3.9, strikes: 3 };
    const undecayed = { noShows: 0, completedSinceLastNoShow: 0, strikes: 3 };

    expect(reliabilityEvidenceMoreRestrictive(undecayed, decayed)).toBe(true);
    expect(reliabilityEvidenceMoreRestrictive(decayed, undecayed)).toBe(false);
  });

  test("ordinary comparisons and the provisional tiebreak are unchanged", () => {
    const worse = { noShows: 0, completedSinceLastNoShow: 0, strikes: 5 };
    const better = { noShows: 0, completedSinceLastNoShow: 0, strikes: 2 };
    const provisional = { ...better, provisionalNoShow: true };

    expect(reliabilityEvidenceMoreRestrictive(worse, better)).toBe(true);
    expect(reliabilityEvidenceMoreRestrictive(better, worse)).toBe(false);
    expect(reliabilityEvidenceMoreRestrictive(provisional, better)).toBe(true);
  });
});
