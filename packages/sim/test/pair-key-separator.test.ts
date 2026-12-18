import { describe, expect, test } from "vitest";
import { pairKey } from "../src/stats.ts";

describe("pairKey", () => {
  test("a separator inside one id does not forge another pair's key", () => {
    expect(pairKey("a|b", "c")).not.toBe(pairKey("a", "b|c"));
    expect(pairKey("a|b", "c")).toBe(pairKey("c", "a|b"));
  });
  test("ordinary pairs stay order-insensitive and distinct", () => {
    expect(pairKey("m2", "m1")).toBe(pairKey("m1", "m2"));
    expect(pairKey("m1", "m2")).not.toBe(pairKey("m1", "m3"));
  });
});
