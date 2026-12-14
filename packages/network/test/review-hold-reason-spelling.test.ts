import { describe, expect, it } from "vitest";
import { classifyReviewHoldCategory } from "../service/review-judge.ts";

describe("classifyReviewHoldCategory reason spelling", () => {
  it("reads a capacity reason however it is spelled in the stored row", () => {
    expect(classifyReviewHoldCategory(null, "budget-reached")).toBe("CapacityHold");
    expect(classifyReviewHoldCategory(null, "Budget Reached")).toBe("CapacityHold");
    expect(classifyReviewHoldCategory(null, " request-limit-reached ")).toBe("CapacityHold");
    expect(classifyReviewHoldCategory(null, "No Provider")).toBe("CapacityHold");
  });
  it("keeps canonical capacity and safety reasons as they are", () => {
    expect(classifyReviewHoldCategory(null, "budget_reached")).toBe("CapacityHold");
    expect(classifyReviewHoldCategory(null, "deadline_too_close")).toBe("CapacityHold");
    expect(classifyReviewHoldCategory(null, "minor_in_roster")).toBe("SafetyHold");
    expect(classifyReviewHoldCategory(null, null)).toBe("NoHold");
  });
});
