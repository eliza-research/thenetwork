import { describe, expect, test } from "vitest";
import { caseOpenedAt } from "../src/people.ts";

describe("case opened time", () => {
  test("a non-finite or negative opened time is unknown, not a real epoch time", () => {
    expect(caseOpenedAt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(caseOpenedAt(-5)).toBe(0);
    expect(caseOpenedAt("not-a-time")).toBe(0);
    expect(caseOpenedAt(undefined)).toBe(0);
  });
  test("a recorded opened time still reads as itself", () => {
    expect(caseOpenedAt(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(caseOpenedAt("1700000000000")).toBe(1_700_000_000_000);
  });
});
