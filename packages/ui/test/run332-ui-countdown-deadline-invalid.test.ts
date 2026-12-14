import { describe, expect, test } from "vitest";
import { Countdown } from "../src/components/console/Countdown.tsx";

describe("ui-countdown-deadline-invalid", () => {
  test("ui-countdown-deadline-invalid", () => {
    expect(JSON.stringify(Countdown({ deadline: Number.NaN, now: 1000 }))).toContain("overdue"); expect(JSON.stringify(Countdown({ deadline: 1e16, now: 1000 }))).toContain("overdue");
    expect(JSON.stringify(Countdown({ deadline: 1000 + 45 * 60000, now: 1000 }))).toContain("45m");
  });
});
