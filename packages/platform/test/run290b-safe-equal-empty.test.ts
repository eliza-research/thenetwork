import { describe, expect, it } from "vitest";
import { safeEqual } from "../src/phone.ts";
describe("platform safeEqual empty secret", () => {
  it("never matches empty", () => {
    expect(safeEqual("", "")).toBe(false);
    expect(safeEqual("secret", "secret")).toBe(true);
  });
});
