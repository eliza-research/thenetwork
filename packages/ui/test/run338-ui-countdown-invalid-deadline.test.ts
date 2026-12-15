import { describe, expect, test } from "vitest";
import { Countdown } from "../src/components/console/Countdown.tsx";

describe("ui-countdown-invalid-deadline", () => {
  test("ui-countdown-invalid-deadline", () => {
    expect(JSON.stringify(Countdown({ deadline: Number.NaN, now: 0 }))).toContain("overdue"); expect(JSON.stringify(Countdown({ deadline: Number.POSITIVE_INFINITY, now: 0 }))).toContain("overdue");
    expect(JSON.stringify(Countdown({ deadline: 3_600_000, now: 0 }))).toContain("1h");
    expect(JSON.stringify(Countdown({ deadline: Number.NaN, now: 0 }))).toContain("text-destructive"); expect(JSON.stringify(Countdown({ deadline: 3_600_000, now: 0 }))).not.toContain("text-destructive");
  });
});
