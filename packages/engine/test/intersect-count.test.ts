import { describe, expect, it } from "vitest";
import { intersectCount } from "../src/match/pair.ts";
describe("intersectCount", () => {
  it("counts each shared tag once, in any order", () => {
    expect(intersectCount(["a", "a", "b"] as never, ["a", "a"] as never)).toBe(1);
    expect(intersectCount(["b", "a"] as never, ["a", "b"] as never)).toBe(2);
    expect(intersectCount(["a"] as never, ["b"] as never)).toBe(0);
  });
});
