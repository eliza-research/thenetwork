import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-stable-stringify-boxed", () => {
  test("eng-stable-stringify-boxed", () => {
    expect(stableStringify(new Number(1))).not.toBe(stableStringify({}));
    expect(stableStringify(new String("x"))).not.toBe(stableStringify(new Boolean(true)));
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
  });
  test("run350 follow-up", () => {
    expect(stableStringify(Object(1n))).not.toBe(stableStringify({}));
    expect(stableStringify(Object(1n))).not.toBe(stableStringify(Object(Symbol("s"))));
    expect(stableStringify(new Number(1))).not.toBe(stableStringify(1));
    expect(stableStringify(new Number(Number.NaN))).not.toBe(stableStringify({}));
    expect(stableStringify({ x: new String("a") })).not.toBe(stableStringify({ x: "a" }));
  });
});

