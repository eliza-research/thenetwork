import { describe, expect, test } from "vitest";
import { Countdown, countdownDeadlineLabelOf, countdownWhatOf } from "../src/components/console/Countdown.tsx";

describe("ui-countdown-padded-what", () => {
  test("ui-countdown-padded-what", () => {
    expect(countdownWhatOf("  Review deadline  ")).toBe("Review deadline");
    expect(countdownWhatOf("Review deadline")).toBe("Review deadline"); expect(countdownWhatOf("   ")).toBe("Review deadline"); expect(countdownWhatOf(undefined)).toBe("Review deadline");
    expect(countdownDeadlineLabelOf("  Fri 12 Dec  ")).toBe("Fri 12 Dec"); expect(countdownDeadlineLabelOf("Fri 12 Dec")).toBe("Fri 12 Dec");
    expect(countdownDeadlineLabelOf("   ")).toBeUndefined(); expect(countdownDeadlineLabelOf(undefined)).toBeUndefined();
    expect(Countdown({ deadline: 3_600_000, now: 0, what: "  Review  ", deadlineLabel: "  Fri 12 Dec  " }).props.title).toBe("Review Fri 12 Dec");
    expect(Countdown({ deadline: 3_600_000, now: 0, what: "Review", deadlineLabel: "   " }).props.title).toBe("Review");
  });
});
