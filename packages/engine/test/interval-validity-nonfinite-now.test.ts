import { describe, expect, test } from "vitest";
import { validityIncludes } from "../src/interval.ts";

describe("validityIncludes with a non-finite clock reading", () => {
  test("an unbounded facet is not valid at a non-finite now", () => {
    expect(validityIncludes({}, NaN)).toBe(false);
    expect(validityIncludes({}, Infinity)).toBe(false);
    expect(validityIncludes({}, -Infinity)).toBe(false);
    expect(validityIncludes({ validFrom: 0 }, NaN)).toBe(false);
    expect(validityIncludes({ validTo: 10 }, Infinity)).toBe(false);
  });

  test("ordinary validity windows are unchanged", () => {
    expect(validityIncludes({}, 10)).toBe(true);
    expect(validityIncludes({ validFrom: 0, validTo: 10 }, 0)).toBe(true);
    expect(validityIncludes({ validFrom: 0, validTo: 10 }, 10)).toBe(true);
    expect(validityIncludes({ validFrom: 11 }, 10)).toBe(false);
    expect(validityIncludes({ validTo: 9 }, 10)).toBe(false);
  });
});
