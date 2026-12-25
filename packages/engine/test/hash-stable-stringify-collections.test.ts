import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify non-plain values", () => {
  test("Date, Map and Set do not collide with an empty object", () => {
    expect(stableStringify(new Date("2026-01-01T00:00:00Z"))).not.toBe(stableStringify({}));
    expect(stableStringify(new Date("2026-01-01T00:00:00Z"))).not.toBe(stableStringify(new Date("2027-01-01T00:00:00Z")));
    expect(stableStringify(new Map([["a", 1]]))).not.toBe(stableStringify({}));
    expect(stableStringify(new Set([1, 2]))).not.toBe(stableStringify({}));
  });
  test("Map and Set order does not change the hash input", () => {
    expect(stableStringify(new Map([["b", 2], ["a", 1]]))).toBe(stableStringify(new Map([["a", 1], ["b", 2]])));
    expect(stableStringify(new Set([2, 1]))).toBe(stableStringify(new Set([1, 2])));
  });
  test("BigInt does not throw and differs from the same number", () => {
    expect(stableStringify(10n)).not.toBe(stableStringify(10));
    expect(stableStringify({ n: 10n })).toContain("10n");
  });
  test("plain JSON values are unchanged", () => {
    expect(stableStringify({ b: 1, a: [2, "x"] })).toBe('{"a":[2,"x"],"b":1}');
  });
});
