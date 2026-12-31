import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify non-plain values", () => {
  test("plain JSON values stringify exactly as before", () => {
    expect(stableStringify({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(stableStringify({ a: undefined, b: 2 })).toBe('{"b":2}');
    expect(stableStringify([1, "two"])).toBe('[1,"two"]');
  });

  test("Dates, Maps, Sets and bigints do not collapse into plain values", () => {
    expect(stableStringify(new Date(0))).not.toBe(stableStringify({}));
    expect(stableStringify(new Date(0))).not.toBe(stableStringify(new Date(1000)));
    expect(stableStringify(new Map([["a", 1]]))).not.toBe(stableStringify({}));
    expect(stableStringify(new Map([["a", 1], ["b", 2]])))
      .toBe(stableStringify(new Map([["b", 2], ["a", 1]])));
    expect(stableStringify(new Set([1, 2]))).toBe(stableStringify(new Set([2, 1])));
    expect(stableStringify(new Set([1]))).not.toBe(stableStringify([1]));
    expect(stableStringify(10n)).not.toBe(stableStringify(10));
    expect(stableStringify([undefined])).not.toBe(stableStringify([null]));
  });

  test("a circular structure throws instead of overflowing the stack", () => {
    const v: Record<string, unknown> = {};
    v.self = v;
    expect(() => stableStringify(v)).toThrow(TypeError);
  });
});
