import { describe, expect, test } from "vitest";
import { pairKey } from "../src/world.ts";
describe("pairKey aliasing", () => {
  test("different pairs differ, order does not", () => {
    expect(pairKey("a|b", "c")).not.toBe(pairKey("a", "b|c"));
    expect(pairKey("b", "a")).toBe(pairKey("a", "b"));
  });
});
