import { describe, expect, test } from "vitest";
import { hash32 } from "../src/rng.ts";

describe("hash32 part separator", () => {
  test("a separator inside one part does not forge another split of the parts", () => {
    expect(hash32("a|", "b")).not.toBe(hash32("a", "|b"));
    expect(hash32("a\u0000", "b")).not.toBe(hash32("a", "\u0000b"));
    expect(hash32("ab", "c")).not.toBe(hash32("a", "bc"));
  });

  test("parts without the separator hash exactly as before, so existing streams keep their seeds", () => {
    expect(hash32("ab", "c")).toBe(3913713501);
    expect(hash32("seed", 42)).toBe(hash32("seed", 42));
  });
});
