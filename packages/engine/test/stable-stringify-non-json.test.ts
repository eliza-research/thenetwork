import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify values JSON cannot name", () => {
  test("a Date, Map, Set or RegExp does not hash as an empty object", () => {
    expect(stableStringify({ at: new Date("2026-12-18T00:00:00.000Z") })).not.toBe(stableStringify({ at: {} }));
    expect(stableStringify({ at: new Date("2026-12-18T00:00:00.000Z") }))
      .not.toBe(stableStringify({ at: new Date("2026-12-19T00:00:00.000Z") }));
    expect(stableStringify({ m: new Map([["a", 1]]) })).not.toBe(stableStringify({ m: {} }));
    expect(stableStringify({ m: new Map([["a", 1]]) })).not.toBe(stableStringify({ m: new Map([["a", 2]]) }));
    expect(stableStringify({ s: new Set([1, 2]) })).not.toBe(stableStringify({ s: new Set([1, 3]) }));
    expect(stableStringify({ r: /a+/i })).not.toBe(stableStringify({ r: /a+/ }));
  });

  test("Map and Set order does not change the hash input", () => {
    expect(stableStringify(new Map([["b", 2], ["a", 1]])))
      .toBe(stableStringify(new Map([["a", 1], ["b", 2]])));
    expect(stableStringify(new Set([2, 1]))).toBe(stableStringify(new Set([1, 2])));
  });

  test("-0 and a bigint do not read as 0 or throw", () => {
    expect(stableStringify({ n: -0 })).not.toBe(stableStringify({ n: 0 }));
    expect(stableStringify({ n: 10n })).not.toBe(stableStringify({ n: 10 }));
  });

  test("plain JSON values keep their spelling", () => {
    expect(stableStringify({ b: [1, "x", null, true], a: { c: 2 } }))
      .toBe('{"a":{"c":2},"b":[1,"x",null,true]}');
    expect(stableStringify({ n: Number.NaN })).toBe('{"n":#NaN}');
  });
});
