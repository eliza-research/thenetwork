import { describe, expect, test } from "vitest";
import { formatDurationMs } from "../web/format.ts";

describe("formatDurationMs rollover", () => {
  test("rounded values roll into the next unit instead of reading 60s/60m/24.0h", () => {
    expect(formatDurationMs(59_500)).toBe("1m");
    expect(formatDurationMs(3_599_000)).toBe("1.0h");
    expect(formatDurationMs(86_399_999)).toBe("1.0d");
  });
  test("a negative duration is unknown, not 1s", () => {
    expect(formatDurationMs(-5_000)).toBeUndefined();
  });
  test("ordinary values are unchanged", () => {
    expect(formatDurationMs(0)).toBe("1s");
    expect(formatDurationMs(30_000)).toBe("30s");
    expect(formatDurationMs(90_000)).toBe("2m");
    expect(formatDurationMs(5_400_000)).toBe("1.5h");
    expect(formatDurationMs(172_800_000)).toBe("2.0d");
    expect(formatDurationMs(null)).toBeUndefined();
  });
});
