import { describe, expect, test } from "vitest";
import { classifyChurnReason } from "../src/analytics/engine.ts";

describe("core-churn-nan-optout", () => {
  test("core-churn-nan-optout", () => {
    { const member = { joinedAt: 0, onboardingComplete: true, activeDays: [8], optedOutAt: Number.NaN }; expect(classifyChurnReason(member as never, 30 * 86400000)).not.toBe("churn_explicit_stop"); }
    { const member = { joinedAt: 0, onboardingComplete: true, activeDays: [8], optedOutAt: 1000 }; expect(classifyChurnReason(member as never, 30 * 86400000)).toBe("churn_explicit_stop"); }
  });
});
