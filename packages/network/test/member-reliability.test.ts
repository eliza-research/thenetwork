import { describe, expect, test } from "vitest";
import { memberReliabilityMultiplier, recordReliabilityChange } from "../src/member-reliability.ts";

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

  test("two concurrent provisionals confirmed in turn charge first plus repeat, not a third charge", () => {
    const start = { noShows: 0, completedSinceLastNoShow: 0 };
    const one = recordReliabilityChange(start, "provisional_no_show");
    const two = recordReliabilityChange(one, "provisional_no_show");
    expect(two.strikes).toBe(5);
    expect(two.provisionalNoShowCount).toBe(2);
    const firstConfirmed = recordReliabilityChange(two, "confirmed_no_show", { provisional: true });
    expect(firstConfirmed.strikes).toBe(5);
    expect(firstConfirmed.noShows).toBe(1);
    expect(firstConfirmed.provisionalNoShow).toBe(true);
    const secondConfirmed = recordReliabilityChange(firstConfirmed, "confirmed_no_show", { provisional: true });
    expect(secondConfirmed.strikes).toBe(5);
    expect(secondConfirmed.noShows).toBe(2);
    expect(secondConfirmed.provisionalNoShow).toBe(false);
  });

  test("two concurrent provisionals reversed in turn leave no strikes", () => {
    const start = { noShows: 0, completedSinceLastNoShow: 0 };
    const one = recordReliabilityChange(start, "provisional_no_show");
    const two = recordReliabilityChange(one, "provisional_no_show");
    const firstReversed = recordReliabilityChange(two, "reverse_provisional_no_show");
    expect(firstReversed.strikes).toBe(2);
    expect(firstReversed.provisionalNoShow).toBe(true);
    const secondReversed = recordReliabilityChange(firstReversed, "reverse_provisional_no_show");
    expect(secondReversed.strikes).toBe(0);
    expect(secondReversed.provisionalNoShow).toBe(false);
  });

  test("confirming a meetup without a provisional does not consume another meetup's provisional", () => {
    const start = { noShows: 0, completedSinceLastNoShow: 0 };
    const provisional = recordReliabilityChange(start, "provisional_no_show");
    const confirmed = recordReliabilityChange(provisional, "confirmed_no_show", { provisional: false });
    expect(confirmed.provisionalNoShowCount).toBe(1);
    expect(confirmed.provisionalNoShow).toBe(true);
    const reversed = recordReliabilityChange(confirmed, "reverse_provisional_no_show");
    expect(reversed.strikes).toBe(2);
    expect(reversed.provisionalNoShow).toBe(false);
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
});
