import { describe, expect, it } from "vitest";
import { hash32 } from "../src/rng.ts";

describe("hash32 part separator", () => {
  it("a pipe inside a part does not read as a part boundary", () => {
    expect(hash32("a|b")).not.toBe(hash32("a", "b"));
    expect(hash32("ab|c")).not.toBe(hash32("ab", "c"));
    expect(hash32("1|23")).not.toBe(hash32(1, 23));
  });

  it("an escaped pipe does not collide with a trailing backslash part", () => {
    expect(hash32("a\\", "b")).not.toBe(hash32("a\\|b"));
  });

  it("parts still cannot be re-split", () => {
    expect(hash32("ab", "c")).not.toBe(hash32("a", "bc"));
  });
});
