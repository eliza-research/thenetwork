import { describe, expect, test } from "vitest";
import { validityIncludes } from "../src/interval.ts";

describe("eng-validity-corrupt-bound", () => {
  test("eng-validity-corrupt-bound", () => {
    expect(validityIncludes({ validFrom: Number.NaN }, 100)).toBe(true);
    expect(validityIncludes({ validTo: Number.NaN }, 100)).toBe(true);
    expect(validityIncludes({ validFrom: 200 }, 100)).toBe(false);
    expect(validityIncludes({ validTo: 50 }, 100)).toBe(false);
  });
});
