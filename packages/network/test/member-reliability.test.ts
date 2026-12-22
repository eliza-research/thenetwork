import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import {
  effectiveReliabilityStrikes,
  memberReliabilityMultiplier,
  RELIABILITY_TIME_DECAY_DAYS,
  recordReliabilityChange,
  reliabilityNoticeMessage,
  reliabilityRecoveryInfo,
  reliabilityTierOf,
} from "../src/member-reliability.ts";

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

  test("two provisional no-shows confirmed in turn charge first plus repeat, not repeat twice", () => {
    const clean = { noShows: 0, completedSinceLastNoShow: 0 };
    const one = recordReliabilityChange(clean, "provisional_no_show");
    const two = recordReliabilityChange(one, "provisional_no_show");
    expect(two.strikes).toBe(5);
    const firstConfirmed = recordReliabilityChange(two, "confirmed_no_show");
    expect(firstConfirmed.strikes).toBe(5);
    expect(firstConfirmed.provisionalNoShow).toBe(true);
    const secondConfirmed = recordReliabilityChange(firstConfirmed, "confirmed_no_show");
    expect(secondConfirmed.strikes).toBe(5);
    expect(secondConfirmed.noShows).toBe(2);
    expect(secondConfirmed.provisionalNoShow).toBe(false);
  });

  test("reversing two provisional no-shows in turn removes both charges", () => {
    const clean = { noShows: 0, completedSinceLastNoShow: 0 };
    const two = recordReliabilityChange(
      recordReliabilityChange(clean, "provisional_no_show"),
      "provisional_no_show",
    );
    const oneReversed = recordReliabilityChange(two, "reverse_provisional_no_show");
    expect(oneReversed.strikes).toBe(2);
    expect(oneReversed.provisionalNoShow).toBe(true);
    const bothReversed = recordReliabilityChange(oneReversed, "reverse_provisional_no_show");
    expect(bothReversed.strikes).toBe(0);
    expect(bothReversed.provisionalNoShow).toBe(false);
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

describe("rolling 30-day reliability decay, notice, and dispute recovery", () => {
  const T0 = Date.UTC(2026, 9, 1, 12);

  test("RelCoolOff (>=5 strikes) decays by 1 strike every 30 clean days so members are never permanently deadlocked", () => {
    const first = recordReliabilityChange({ noShows: 0, completedSinceLastNoShow: 0 }, "confirmed_no_show", T0);
    const coolOff = recordReliabilityChange(first, "confirmed_no_show", T0 + DAY);
    expect(coolOff.strikes).toBe(5);
    expect(coolOff.lastStrikeAt).toBe(T0 + DAY);

    // Day 29 after last strike: still in RelCoolOff
    const day29 = T0 + DAY + 29 * DAY;
    expect(effectiveReliabilityStrikes(coolOff, day29)).toBe(5);
    expect(reliabilityTierOf(coolOff, day29)).toBe("RelCoolOff");
    expect(memberReliabilityMultiplier(coolOff, day29)).toBeLessThan(1);

    // Day 30 after last strike: steps down 5 -> 4 (RelConfirmRequired; deadlock broken!)
    const day30 = T0 + DAY + RELIABILITY_TIME_DECAY_DAYS * DAY;
    expect(effectiveReliabilityStrikes(coolOff, day30)).toBe(4);
    expect(reliabilityTierOf(coolOff, day30)).toBe("RelConfirmRequired");

    // Day 90: steps down 5 -> 2 (RelOk)
    const day90 = T0 + DAY + 3 * RELIABILITY_TIME_DECAY_DAYS * DAY;
    expect(effectiveReliabilityStrikes(coolOff, day90)).toBe(2);
    expect(reliabilityTierOf(coolOff, day90)).toBe("RelOk");

    // Day 150: fully cleared back to 0 strikes and 1.00 multiplier
    const day150 = T0 + DAY + 5 * RELIABILITY_TIME_DECAY_DAYS * DAY;
    expect(effectiveReliabilityStrikes(coolOff, day150)).toBe(0);
    expect(reliabilityTierOf(coolOff, day150)).toBe("RelOk");
    expect(memberReliabilityMultiplier(coolOff, day150)).toBe(1);
  });

  test("reliabilityNoticeMessage explains cool-off duration, 30-day decay, and DISPUTE NO-SHOW", () => {
    const coolOff = { noShows: 2, completedSinceLastNoShow: 0, strikes: 5, lastStrikeAt: T0 };
    const info = reliabilityRecoveryInfo(coolOff, T0);
    expect(info).toMatchObject({
      rawStrikes: 5,
      effectiveStrikes: 5,
      tier: "RelCoolOff",
      inCoolOff: true,
      daysUntilNextDecay: 30,
      daysUntilCoolOffLifts: 30,
    });
    const notice = reliabilityNoticeMessage(info);
    expect(notice).toBeTruthy();
    expect(notice).toMatch(/cool-off/i);
    expect(notice).toMatch(/30 days/i);
    expect(notice).toMatch(/DISPUTE NO-SHOW/);

    const okInfo = reliabilityRecoveryInfo({ noShows: 0, completedSinceLastNoShow: 0, strikes: 0 }, T0);
    expect(reliabilityNoticeMessage(okInfo)).toBeNull();
  });

  test("reverse_confirmed_no_show and staff_clear restore standing immediately", () => {
    const coolOff = { noShows: 2, completedSinceLastNoShow: 0, strikes: 5, lastStrikeAt: T0 };
    const reversed = recordReliabilityChange(coolOff, "reverse_confirmed_no_show", T0 + DAY);
    expect(reversed.noShows).toBe(1);
    expect(reversed.strikes).toBe(2);
    expect(reliabilityTierOf(reversed, T0 + DAY)).toBe("RelOk");

    const cleared = recordReliabilityChange(coolOff, "staff_clear", T0 + DAY);
    expect(cleared.strikes).toBe(0);
    expect(cleared.noShows).toBe(0);
    expect(cleared.lastStrikeAt).toBeUndefined();
    expect(reliabilityTierOf(cleared, T0 + DAY)).toBe("RelOk");
    expect(memberReliabilityMultiplier(cleared, T0 + DAY)).toBe(1);
  });
});
