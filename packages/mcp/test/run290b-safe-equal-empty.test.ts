import { describe, expect, it } from "vitest";
import { safeEqual } from "../src/util.ts";
describe("safeEqual empty secret", () => {
  it("never matches empty, still matches a real value", () => {
    expect(safeEqual("", "")).toBe(false);
    expect(safeEqual("", "x")).toBe(false);
    expect(safeEqual("secret", "secret")).toBe(true);
    expect(safeEqual("secret", "secreu")).toBe(false);
  });
});
