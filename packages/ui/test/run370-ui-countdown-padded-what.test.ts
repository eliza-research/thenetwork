import { describe, expect, test } from "vitest";
import { countdownWhatOf } from "../src/components/console/Countdown.tsx";

describe("ui-countdown-padded-what", () => {
  test("ui-countdown-padded-what", () => {
    expect(countdownWhatOf("  Review deadline  ")).toBe("Review deadline");
    expect(countdownWhatOf("Review deadline")).toBe("Review deadline"); expect(countdownWhatOf("   ")).toBe("Review deadline"); expect(countdownWhatOf(undefined)).toBe("Review deadline");
  });
});
