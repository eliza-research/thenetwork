import { describe, expect, it } from "vitest";
import { pairKey } from "../src/stats.ts";
describe("pairKey", () => {
  it("distinguishes pairs that join to the same text", () => {
    expect(pairKey("a|b", "c")).not.toBe(pairKey("a", "b|c"));
    expect(pairKey("b", "a")).toBe(pairKey("a", "b"));
  });
});
