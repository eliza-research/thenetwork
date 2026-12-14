import { describe, expect, test } from "vitest";
import { validityIncludes } from "../src/interval.ts";

describe("validity-nonfinite-now", () => {
  test("validity-nonfinite-now", () => {
    expect(validityIncludes({}, Number.NaN)).toBe(false);
    expect(validityIncludes({}, Number.POSITIVE_INFINITY)).toBe(false);
    expect(validityIncludes({}, 1000)).toBe(true);
    expect(validityIncludes({ validTo: 500 }, 1000)).toBe(false);
  });
});
