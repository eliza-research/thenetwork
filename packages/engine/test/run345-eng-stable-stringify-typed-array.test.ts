import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-stable-stringify-typed-array", () => {
  test("eng-stable-stringify-typed-array", () => {
    expect(stableStringify(new Float64Array([1, 2]))).not.toBe(stableStringify({ 0: 1, 1: 2 }));
    expect(stableStringify(new Uint8Array([1, 2]))).not.toBe(stableStringify(new Int8Array([1, 2])));
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
  });
});
