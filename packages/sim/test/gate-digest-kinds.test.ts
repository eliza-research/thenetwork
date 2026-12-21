import { describe, expect, test } from "vitest";
import { digest } from "../blocks/gate.ts";

describe("gate digest", () => {
  test("outputs JSON spells the same do not share a digest", () => {
    expect(digest({ a: undefined })).not.toBe(digest({}));
    expect(digest(new Map([["a", 1]]))).not.toBe(digest({}));
    expect(digest(new Set([1, 2]))).not.toBe(digest({}));
    expect(digest({ a: Number.NaN })).not.toBe(digest({ a: null }));
    expect(digest({ a: Infinity })).not.toBe(digest({ a: null }));
    expect(digest({ a: -0 })).not.toBe(digest({ a: 0 }));
    expect(digest(undefined)).not.toBe(digest(null));
  });

  test("the same output digests the same regardless of key or collection order", () => {
    expect(digest({ a: 1, b: [2, 3] })).toBe(digest({ b: [2, 3], a: 1 }));
    expect(digest(new Map([["a", 1], ["b", 2]]))).toBe(digest(new Map([["b", 2], ["a", 1]])));
    expect(digest(new Set([1, 2]))).toBe(digest(new Set([2, 1])));
    const shared = { n: 1 };
    expect(digest({ x: shared, y: shared })).toBe(digest({ x: { n: 1 }, y: { n: 1 } }));
  });
});
