import { describe, expect, test } from "vitest";
import { recordReliabilityChange } from "../src/member-reliability.ts";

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
});
