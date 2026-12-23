import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("stableStringify", () => {
  test("a Date serialises as its ISO string, like JSON.stringify, not as an empty object", () => {
    expect(stableStringify({ at: new Date(0) })).toBe('{"at":"1970-01-01T00:00:00.000Z"}');
    expect(stableStringify({ at: new Date(0) })).not.toBe(stableStringify({ at: new Date(86_400_000) }));
    expect(stableStringify([new Date(0)])).toBe('["1970-01-01T00:00:00.000Z"]');
  });
  test("plain JSON values keep their existing form and key order independence", () => {
    expect(stableStringify({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(stableStringify({ a: undefined, b: 2 })).toBe('{"b":2}');
    expect(stableStringify({ n: Number.NaN })).toBe('{"n":#NaN}');
  });
});
