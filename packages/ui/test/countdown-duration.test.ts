import { describe, expect, it } from "vitest";
import { formatDuration } from "../src/components/console/Countdown.tsx";

describe("formatDuration", () => {
  it("reads a non-finite duration as zero instead of printing NaN", () => {
    expect(formatDuration(Number.NaN)).toBe("0m");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0m");
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe("0m");
  });

  it("keeps ordinary durations unchanged", () => {
    expect(formatDuration(0)).toBe("0m");
    expect(formatDuration(-5_000)).toBe("0m");
    expect(formatDuration(45 * 60_000)).toBe("45m");
    expect(formatDuration((4 * 60 + 12) * 60_000)).toBe("4h 12m");
    expect(formatDuration((2 * 24 + 3) * 60 * 60_000)).toBe("2d 3h");
  });
});
