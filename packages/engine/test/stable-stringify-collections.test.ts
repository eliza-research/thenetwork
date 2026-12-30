import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify collections", () => {
  test("different dates, maps and sets do not collide", () => {
    expect(stableStringify(new Date(0))).not.toBe(stableStringify(new Date(1)));
    expect(stableStringify(new Map([["a", 1]]))).not.toBe(stableStringify(new Map([["a", 2]])));
    expect(stableStringify(new Set([1]))).not.toBe(stableStringify(new Set([2])));
    expect(stableStringify({ at: new Date(0) })).not.toBe(stableStringify({ at: {} }));
  });

  test("insertion order still does not matter, and plain values read as before", () => {
    expect(stableStringify(new Map([["b", 2], ["a", 1]]))).toBe(stableStringify(new Map([["a", 1], ["b", 2]])));
    expect(stableStringify(new Set([2, 1]))).toBe(stableStringify(new Set([1, 2])));
    expect(stableStringify({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(stableStringify([1, "x", null])).toBe('[1,"x",null]');
  });

  test("a shared reference is spelled out twice and a cycle does not recurse forever", () => {
    const shared = { a: 1 };
    expect(stableStringify({ x: shared, y: shared })).toBe('{"x":{"a":1},"y":{"a":1}}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(stableStringify(cyclic)).toContain("#circular");
  });
});
