import { describe, expect, test } from "vitest";
import { hash32 } from "../src/rng.ts";

describe("hash32 part framing", () => {
  test("the separator keeps part boundaries distinct", () => {
    expect(hash32("ab", "c")).not.toBe(hash32("a", "bc"));
    expect(hash32("a", "b")).toBe(hash32("a", "b"));
  });

  test("a part containing the separator does not alias split parts", () => {
    // Before the framing fix, hash32("a|b") and hash32("a", "b") both fed
    // "a|b|" to FNV-1a from the same state and always collided, so a fork
    // label or path containing "|" shared a stream with a different tuple.
    // The framed form of ("a|b") feeds "3:a|b|" from a different starting
    // state than the legacy tuple ("3:a", "b") feeds the same sequence
    // from, and each FNV-1a step is bijective in the state, so these
    // provably differ; likewise for the two-part framed tuple.
    expect(hash32("a|b")).not.toBe(hash32("3:a", "b"));
    expect(hash32("a|b", "c")).not.toBe(hash32("3:a", "b", "1:c"));
    expect(hash32("a|b")).not.toBe(hash32("a", "b"));
  });
});
