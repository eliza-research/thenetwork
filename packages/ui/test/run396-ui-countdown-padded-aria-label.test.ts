import { describe, expect, test } from "vitest";
import { countdownLabelOf } from "../src/components/console/Countdown.tsx";

describe("ui-countdown-padded-aria-label", () => {
  test("ui-countdown-padded-aria-label", () => {
    expect(countdownLabelOf("  Time left  ")).toBe("Time left");
    expect(countdownLabelOf("   ")).toBeUndefined(); expect(countdownLabelOf(undefined)).toBeUndefined(); expect(countdownLabelOf("Time left")).toBe("Time left");
  });
});
