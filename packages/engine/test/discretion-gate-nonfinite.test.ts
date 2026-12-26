import { describe, expect, test } from "vitest";
import { discretionGateOk } from "../src/humanVector.ts";

describe("discretionGateOk non-finite readings", () => {
  test("NaN publicity/economic readings take the strict gate", () => {
    expect(discretionGateOk(NaN, NaN, 0, 50, false)).toBe(false);
    expect(discretionGateOk(NaN, 10, 90, 10, false)).toBe(true);
  });
  test("ordinary readings are unchanged", () => {
    expect(discretionGateOk(10, 10, 0, 50, false)).toBe(true);
    expect(discretionGateOk(70, 10, 0, 50, false)).toBe(false);
  });
});
