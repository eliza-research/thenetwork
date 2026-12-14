import { describe, expect, test } from "vitest";
import { hash32 } from "../src/rng.ts";

describe("core-hash32-separator-escape", () => {
  test("core-hash32-separator-escape", () => {
    expect(hash32("a|b", "c")).not.toBe(hash32("a", "b|c"));
    expect(hash32(1)).not.toBe(hash32("1"));
    expect(hash32("ab", "c")).not.toBe(hash32("a", "bc"));
  });
});
