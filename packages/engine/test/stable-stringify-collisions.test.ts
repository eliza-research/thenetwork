import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify hash-input collisions", () => {
  test("undefined, null and a function do not collide inside an array", () => {
    expect(stableStringify([undefined])).not.toBe(stableStringify([null]));
    expect(stableStringify([() => 1])).not.toBe(stableStringify([null]));
    expect(stableStringify([undefined])).not.toBe(stableStringify([() => 1]));
  });

  test("-0 and 0 hash differently, like the other special numbers", () => {
    expect(stableStringify(-0)).not.toBe(stableStringify(0));
    expect(stableStringify({ a: -0 })).not.toBe(stableStringify({ a: 0 }));
  });

  test("a bigint stringifies instead of throwing", () => {
    expect(stableStringify(10n)).not.toBe(stableStringify(10));
    expect(stableStringify([10n])).not.toBe(stableStringify(["10"]));
  });

  test("ordinary values keep their previous form", () => {
    expect(stableStringify({ b: 1, a: "x" })).toBe('{"a":"x","b":1}');
    expect(stableStringify([1, null, true])).toBe("[1,null,true]");
    expect(stableStringify(Number.NaN)).toBe("#NaN");
    expect(stableStringify({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
});
