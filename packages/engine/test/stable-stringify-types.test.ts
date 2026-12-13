import { describe, expect, it } from "vitest";
import { stableStringify } from "../src/hash.ts";
describe("stableStringify non-JSON values", () => {
  it("distinguishes Date, Map, Set and BigInt from an empty object", () => {
    expect(stableStringify({ a: new Date(0) })).not.toBe(stableStringify({ a: {} }));
    expect(stableStringify({ a: new Map([["x", 1]]) })).not.toBe(stableStringify({ a: new Map([["x", 2]]) }));
    expect(stableStringify({ a: new Set([1, 2]) })).toBe(stableStringify({ a: new Set([2, 1]) }));
    expect(stableStringify({ a: 10n })).not.toBe(stableStringify({ a: 10 }));
    expect(stableStringify({ a: 1 })).toBe('{"a":1}');
  });
});
