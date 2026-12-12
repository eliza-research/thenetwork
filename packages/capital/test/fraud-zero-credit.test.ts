import { describe, expect, test } from "vitest";
import { isCapitalFraudCandidate } from "../../core/src/generated/capitalLedger.ts";

describe("capital fraud reversal candidates", () => {
  test("a zero-amount credit is reversed on confirmed fraud", () => {
    // positiveSign only: the amount no longer gates reversal, so staged
    // feedback credited at zero cannot keep earning after fraud is confirmed.
    expect(isCapitalFraudCandidate(true, false)).toBe(true);
  });

  test("already-reversed and negative entries are not candidates", () => {
    expect(isCapitalFraudCandidate(true, true)).toBe(false);
    expect(isCapitalFraudCandidate(false, false)).toBe(false);
  });
});
