import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify non-plain values", () => {
  test("a Date, Map and Set do not hash as the empty object", () => {
    expect(stableStringify(new Date(0))).not.toBe(stableStringify({}));
    expect(stableStringify(new Date(0))).not.toBe(stableStringify(new Date(1)));
    expect(stableStringify(new Map([["a", 1]]))).not.toBe(stableStringify({}));
    expect(stableStringify(new Map([["a", 1]]))).toBe(stableStringify(new Map([["a", 1]])));
    expect(stableStringify(new Set([1, 2]))).toBe(stableStringify(new Set([2, 1])));
    expect(stableStringify(new Set([1]))).not.toBe(stableStringify(new Set([2])));
  });
  test("an undefined array element is not a null element", () => {
    expect(stableStringify([undefined])).not.toBe(stableStringify([null]));
  });
  test("plain JSON values are unchanged", () => {
    expect(stableStringify({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
  });
});
