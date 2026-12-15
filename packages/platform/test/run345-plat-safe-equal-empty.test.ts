import { describe, expect, test } from "vitest";
import { safeEqual } from "../src/phone.ts";

describe("plat-safe-equal-empty", () => {
  test("plat-safe-equal-empty", () => {
    expect(safeEqual("", "")).toBe(false);
    expect(safeEqual("secret", "")).toBe(false);
    expect(safeEqual("secret", "secret")).toBe(true);
    expect(safeEqual("secret", "secreu")).toBe(false);
  });
});
