import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify distinguishes values JSON.stringify conflates", () => {
  test("-0 and 0 hash differently, as do undefined and null in an array", () => {
    expect(stableStringify({ a: -0 })).not.toBe(stableStringify({ a: 0 }));
    expect(stableStringify({ a: [-0] })).not.toBe(stableStringify({ a: [0] }));
    expect(stableStringify({ a: [undefined] })).not.toBe(stableStringify({ a: [null] }));
    expect(stableStringify(undefined)).not.toBe(stableStringify(null));
  });

  test("the markers cannot collide with the same text as a string", () => {
    expect(stableStringify({ a: -0 })).not.toBe(stableStringify({ a: "#-0" }));
    expect(stableStringify({ a: [undefined] })).not.toBe(stableStringify({ a: ["#undefined"] }));
  });

  test("undefined object values are still omitted, and ordinary values are unchanged", () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe(stableStringify({ a: 1 }));
    expect(stableStringify({ b: [1, "x", null, true], a: 0 })).toBe('{"a":0,"b":[1,"x",null,true]}');
  });
});
