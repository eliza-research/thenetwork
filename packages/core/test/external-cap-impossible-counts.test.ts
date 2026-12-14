import { describe, expect, test } from "vitest";
import { computeExternalApprovalCap } from "../src/externalEvents.ts";

describe("computeExternalApprovalCap impossible counts", () => {
  test("a non-finite or fractional count approves nobody instead of throwing", () => {
    expect(computeExternalApprovalCap(Number.NaN, 100, 50)).toBe(0);
    expect(computeExternalApprovalCap(10, 100, Number.POSITIVE_INFINITY)).toBe(0);
    expect(computeExternalApprovalCap(10.5, 100, 50)).toBe(0);
    expect(computeExternalApprovalCap(10, 100.5, 50)).toBe(0);
  });

  test("whole counts keep their cap", () => {
    expect(computeExternalApprovalCap(10, 100, 50)).toBe(5);
    expect(computeExternalApprovalCap(-1, 100, 50)).toBe(0);
    expect(computeExternalApprovalCap(10, 0, 50)).toBe(0);
  });
});
