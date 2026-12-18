import { describe, expect, test } from "vitest";
import { memberReliabilityMultiplier, recordReliabilityChange, reliabilityEvidenceMoreRestrictive } from "../src/member-reliability.ts";

describe("first no-show grace", () => {
  test("first no-show adds two strikes even with late-cancel strikes", () => {
    const before = { noShows: 0, completedSinceLastNoShow: 0, strikes: 2, lateCancels4h: 1 };
    expect(recordReliabilityChange(before, "confirmed_no_show").strikes).toBe(4);
    const projected = { ...before, noShows: 0 };
    expect(recordReliabilityChange(projected, "confirmed_no_show").strikes).toBe(4);
  });

  test("second no-show adds three strikes", () => {
    const before = { noShows: 1, completedSinceLastNoShow: 0, strikes: 2 };
    expect(recordReliabilityChange(before, "confirmed_no_show").strikes).toBe(5);
    const projected = { ...before, noShows: 0 };
    expect(recordReliabilityChange(projected, "confirmed_no_show").strikes).toBe(5);
  });

  test("first no-show with no prior strikes stays in RelOk", () => {
    const before = { noShows: 0, completedSinceLastNoShow: 0 };
    expect(recordReliabilityChange(before, "confirmed_no_show").strikes).toBe(2);
  });

  test("reversing a first provisional no-show preserves prior late-cancel strikes", () => {
    const before = recordReliabilityChange(
      { noShows: 0, completedSinceLastNoShow: 0 },
      "late_cancel_4h",
    );
    const provisional = recordReliabilityChange(before, "provisional_no_show");
    const reversed = recordReliabilityChange(provisional, "reverse_provisional_no_show");
    expect(reversed.strikes).toBe(before.strikes);
  });

  test("reversing a repeat provisional no-show preserves prior strikes", () => {
    const before = { noShows: 1, completedSinceLastNoShow: 0, strikes: 2 };
    const provisional = recordReliabilityChange(before, "provisional_no_show");
    expect(provisional.strikes).toBe(5);
    const reversed = recordReliabilityChange(provisional, "reverse_provisional_no_show");
    expect(reversed.strikes).toBe(before.strikes);
  });

  test("non-finite evidence counts keep the multiplier inside [0.50, 1.00]", () => {
    const multiplier = memberReliabilityMultiplier({
      noShows: Number.NaN,
      completedSinceLastNoShow: Number.NaN,
      strikes: Number.POSITIVE_INFINITY,
      lateCancels4h: Number.NaN,
      completed90d: Number.NaN,
    });
    expect(Number.isFinite(multiplier)).toBe(true);
    expect(multiplier).toBeGreaterThanOrEqual(0.5);
    expect(multiplier).toBeLessThanOrEqual(1);
  });

  test("a non-finite clean-attendance count does not erase restrictive evidence", () => {
    const clean = { noShows: 0, completedSinceLastNoShow: 0, strikes: 0 };
    for (const completedSinceLastNoShow of [Number.POSITIVE_INFINITY, Number.NaN]) {
      const restrictive = { noShows: 3, completedSinceLastNoShow, strikes: 10 };
      expect(reliabilityEvidenceMoreRestrictive(restrictive, clean)).toBe(true);
      expect(reliabilityEvidenceMoreRestrictive(clean, restrictive)).toBe(false);
    }
  });
});
