import { describe, expect, test } from "vitest";
import { safeEqual } from "../src/phone.ts";

describe("plat-safe-equal-nonstring", () => {
  test("plat-safe-equal-nonstring", () => {
    expect(safeEqual(null as never, "secret")).toBe(false);
    expect(safeEqual("secret", undefined as never)).toBe(false);
    expect(safeEqual("secret", "secret")).toBe(true);
    expect(safeEqual("secret", "other")).toBe(false);
  });
});
