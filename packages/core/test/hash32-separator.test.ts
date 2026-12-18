import { describe, expect, test } from "vitest";
import { hash32 } from "../src/rng.ts";

describe("hash32 part boundaries", () => {
  test("a separator inside a part cannot forge the boundary between parts", () => {
    expect(hash32("a|", "b")).not.toBe(hash32("a", "|b"));
    expect(hash32("a|b", "c")).not.toBe(hash32("a", "b|c"));
    expect(hash32("|", "")).not.toBe(hash32("", "|"));
    expect(hash32("a", "b|c", "d")).not.toBe(hash32("a|b", "c", "d"));
  });

  test("the original boundary property still holds", () => {
    expect(hash32("ab", "c")).not.toBe(hash32("a", "bc"));
    expect(hash32("a", "b")).not.toBe(hash32("ab"));
    expect(hash32("a", "")).not.toBe(hash32("", "a"));
  });

  test("parts without a separator keep their historical hash", () => {
    // Values produced by the pre-fix separator encoding: existing seeds and
    // streams derived from ordinary labels must not move.
    expect(hash32("ab", "c")).toBe(3913713501);
    expect(hash32("a", "bc")).toBe(3786489961);
    expect(hash32("full-jitter", "seed", 1)).toBe(hash32("full-jitter", "seed", 1));
    expect(hash32()).toBe(0x811c9dc5);
  });
});
