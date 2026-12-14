import { describe, expect, test } from "vitest";
import { stableStringify } from "../src/hash.ts";

describe("eng-hash-bigint", () => {
  test("eng-hash-bigint", () => {
    expect(stableStringify({ a: 1n })).toBe("{\"a\":#1n}"); expect(stableStringify(1n)).not.toBe(stableStringify("1"));
    expect(stableStringify({ b: 2, a: 1 })).toBe("{\"a\":1,\"b\":2}");
  });
});
