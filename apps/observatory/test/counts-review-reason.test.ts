import { describe, expect, test } from "vitest";
import { countsOpp } from "../src/shape.ts";

describe("counts-only review", () => {
  test("does not carry the exception reason, edit targets or invalidation text", () => {
    const opp = {
      id: "o1", explanations: {}, objective: "x",
      review: {
        queuedAt: 1, decision: "approve", note: "n", judgeExplanation: "j", reviewer: "r",
        exceptionReason: "member said something private", edits: ["explanation:m1"],
        invalidated: "gate failed for m1",
      },
    } as never;
    const shaped = countsOpp(opp) as unknown as { review: Record<string, unknown> };
    expect(shaped.review.exceptionReason).toBeUndefined();
    expect(shaped.review.edits).toBeUndefined();
    expect(shaped.review.invalidated).toBeUndefined();
    expect(shaped.review.decision).toBe("approve");
  });
});
