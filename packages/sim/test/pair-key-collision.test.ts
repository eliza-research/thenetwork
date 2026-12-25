import { describe, expect, test } from "vitest";
import { pairKey } from "../src/stats.ts";

describe("pairKey", () => {
  test("ids containing the separator do not collide with a different pair", () => {
    expect(pairKey("a|b", "c")).not.toBe(pairKey("a", "b|c"));
  });
  test("still order-independent", () => {
    expect(pairKey("b", "a")).toBe(pairKey("a", "b"));
    expect(pairKey("a|b", "c")).toBe(pairKey("c", "a|b"));
  });
});
