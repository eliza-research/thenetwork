import { describe, expect, test } from "vitest";
import { formatDuration } from "../src/components/console/Countdown.tsx";

describe("formatDuration", () => {
  test("a non-finite span reads as no time left, not NaNm or Infinityd", () => {
    expect(formatDuration(Number.NaN)).toBe("0m");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0m");
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe("0m");
  });

  test("finite spans keep their spelling", () => {
    expect(formatDuration(45 * 60_000)).toBe("45m");
    expect(formatDuration((4 * 60 + 12) * 60_000)).toBe("4h 12m");
    expect(formatDuration((2 * 24 + 3) * 60 * 60_000)).toBe("2d 3h");
    expect(formatDuration(-60_000)).toBe("0m");
  });
});
