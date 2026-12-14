import { describe, expect, test } from "vitest";
import { safeEqual } from "../src/phone.ts";

describe("platform-safeequal-empty", () => {
  test("platform-safeequal-empty", () => {
    expect(safeEqual("", "")).toBe(false);
    expect(safeEqual("abc", "abc")).toBe(true);
  });
});
