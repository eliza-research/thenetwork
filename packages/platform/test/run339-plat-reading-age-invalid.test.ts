import { describe, expect, test } from "vitest";
import { readingAge } from "../src/age.ts";

describe("plat-reading-age-invalid", () => {
  test("plat-reading-age-invalid", () => {
    expect(readingAge({ kind: "age", age: NaN }, 0)).toBe(-1);
    expect(readingAge({ kind: "age", age: -5 }, 0)).toBe(-1);
    expect(readingAge({ kind: "age", age: 30 }, 0)).toBe(30);
    expect(readingAge({ kind: "birthDate", birthDate: 0 }, 0)).toBe(-1); expect(readingAge({ kind: "birthDate", birthDate: 10101 }, 0)).toBe(-1); expect(readingAge({ kind: "birthDate", birthDate: 20000101 }, Date.UTC(2026, 0, 1))).toBeGreaterThan(20);
  });
});
