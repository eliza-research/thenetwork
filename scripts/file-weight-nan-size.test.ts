import { describe, expect, test } from "vitest";
import { fileWeight } from "./vitest-shard.ts";

describe("fileWeight size bounds", () => {
  test("a NaN or negative size gets the minimum weight, never NaN", () => {
    expect(fileWeight("packages/core/test/plain.test.ts", Number.NaN)).toBe(1);
    expect(fileWeight("packages/core/test/plain.test.ts", -50_000)).toBe(1);
    expect(fileWeight("packages/core/test/plain.test.ts", Number.NEGATIVE_INFINITY)).toBe(1);
  });
  test("ordinary and huge sizes keep their capped weights", () => {
    expect(fileWeight("packages/core/test/plain.test.ts", 0)).toBe(1);
    expect(fileWeight("packages/core/test/plain.test.ts", 12_001)).toBe(3);
    expect(fileWeight("packages/core/test/plain.test.ts", Number.POSITIVE_INFINITY)).toBe(10);
    expect(fileWeight("packages/core/test/plain.integration.test.ts", Number.NaN)).toBe(12);
  });
});
