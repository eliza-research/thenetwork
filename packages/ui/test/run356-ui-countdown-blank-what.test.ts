import { describe, expect, test } from "vitest";
import { Countdown } from "../src/components/console/Countdown.tsx";

describe("ui-countdown-blank-what", () => {
  test("ui-countdown-blank-what", () => {
    { const out = JSON.stringify(Countdown({ deadline: 3600000, now: 0, what: " ", deadlineLabel: " ", prefix: "Due in " })); expect(out).toContain("Review deadline"); expect(out).not.toContain("  "); }
    { const out = JSON.stringify(Countdown({ deadline: 3600000, now: 0, what: "Review deadline", deadlineLabel: "Fri" })); expect(out).toContain("Review deadline Fri"); }
  });
});
