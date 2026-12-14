import { describe, expect, test } from "vitest";
import { safeEqual } from "../src/util.ts";

describe("mcp-safe-equal-empty", () => {
  test("mcp-safe-equal-empty", () => {
    expect(safeEqual("", "")).toBe(false);
    expect(safeEqual("secret", "secret")).toBe(true);
    expect(safeEqual("secret", "secreu")).toBe(false);
  });
});
