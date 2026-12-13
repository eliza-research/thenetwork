import { describe, expect, test } from "vitest";
import { formatDurationMs } from "../web/format.ts";

describe("formatDurationMs", () => {
  test("promotes a value that rounds up to the next unit", () => {
    expect(formatDurationMs(59_600)).toBe("1m");
    expect(formatDurationMs(3_576_000)).toBe("1.0h");
    expect(formatDurationMs(86_399_999)).toBe("1.0d");
  });

  test("keeps ordinary durations and rejects a negative one", () => {
    expect(formatDurationMs(0)).toBe("1s");
    expect(formatDurationMs(45_000)).toBe("45s");
    expect(formatDurationMs(90_000)).toBe("2m");
    expect(formatDurationMs(5_400_000)).toBe("1.5h");
    expect(formatDurationMs(172_800_000)).toBe("2.0d");
    expect(formatDurationMs(-5_000)).toBeUndefined();
    expect(formatDurationMs(null)).toBeUndefined();
  });
});
