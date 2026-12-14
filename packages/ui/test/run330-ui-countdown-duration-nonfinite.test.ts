import { describe, expect, test } from "vitest";
import { formatDuration } from "../src/components/console/Countdown.tsx";

describe("ui-countdown-duration-nonfinite", () => {
  test("ui-countdown-duration-nonfinite", () => {
    expect(formatDuration(Number.NaN)).toBe("0m"); expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0m");
    expect(formatDuration(45 * 60000)).toBe("45m"); expect(formatDuration(4 * 3600000 + 12 * 60000)).toBe("4h 12m"); expect(formatDuration(-5)).toBe("0m");
  });
});
