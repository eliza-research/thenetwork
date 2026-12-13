// spec/consolePanels.md, "A deadline countdown turns amber under an hour and red under ten minutes":
// a non-finite duration must not render as "NaNm"/"Infinityd" in the countdown label.
import { describe, expect, it } from "vitest";
import { formatDuration } from "../src/components/console/Countdown.tsx";

describe("formatDuration non-finite input", () => {
  it("reads NaN and Infinity as no time left", () => {
    expect(formatDuration(Number.NaN)).toBe("0m");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0m");
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe("0m");
  });

  it("still formats ordinary durations", () => {
    expect(formatDuration(0)).toBe("0m");
    expect(formatDuration(-5_000)).toBe("0m");
    expect(formatDuration(45 * 60_000)).toBe("45m");
    expect(formatDuration(252 * 60_000)).toBe("4h 12m");
    expect(formatDuration(51 * 3_600_000)).toBe("2d 3h");
  });
});
