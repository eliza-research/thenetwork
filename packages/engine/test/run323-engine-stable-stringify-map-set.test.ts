import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("engine-stable-stringify-map-set", () => {
  test("engine-stable-stringify-map-set", () => {
    expect(stableStringify(new Map([["a", 1]]))).not.toBe(stableStringify({}));
    expect(stableStringify(new Map([["b", 2], ["a", 1]]))).toBe(stableStringify(new Map([["a", 1], ["b", 2]])));
    expect(stableStringify(new Set([2, 1]))).toBe(stableStringify(new Set([1, 2])));
    expect(stableStringify({ b: 2, a: 1 })).toBe(stableStringify({ a: 1, b: 2 }));
  });
});
