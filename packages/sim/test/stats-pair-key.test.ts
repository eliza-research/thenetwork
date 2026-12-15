import { expect, test } from "vitest";
import { pairKey } from "../src/stats.ts";

test("pairKey is symmetric and pipe-bearing ids do not collide across pairs", () => {
  expect(pairKey("a", "b")).toBe(pairKey("b", "a"));
  expect(pairKey("x|y", "z")).not.toBe(pairKey("x", "y|z"));
  expect(pairKey("x|y", "z")).toBe(pairKey("z", "x|y"));
});
