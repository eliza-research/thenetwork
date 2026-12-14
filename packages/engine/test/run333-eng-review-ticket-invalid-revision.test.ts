import { describe, expect, test } from "vitest";
import { reviewTicket } from "../src/reviewJudge.ts";

describe("eng-review-ticket-invalid-revision", () => {
  test("eng-review-ticket-invalid-revision", () => {
    expect(reviewTicket("opp1", 1.5)).toBe(reviewTicket("opp1", 0)); expect(reviewTicket("opp1", -2)).toBe(reviewTicket("opp1", 0)); expect(reviewTicket("opp1", Number.NaN)).toBe(reviewTicket("opp1", 0));
    const t = reviewTicket("opp1", 3); expect(t).toBe(reviewTicket("opp1", 3)); expect(t).toBeGreaterThanOrEqual(0); expect(t).toBeLessThan(100);
  });
});
