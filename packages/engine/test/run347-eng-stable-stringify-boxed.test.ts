import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-stable-stringify-boxed", () => {
  test("eng-stable-stringify-boxed", () => {
    expect(stableStringify(new Number(1))).not.toBe(stableStringify({}));
    expect(stableStringify(new String("x"))).not.toBe(stableStringify(new Boolean(true)));
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
  });
});
