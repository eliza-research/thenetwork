import { describe, expect, test } from "vitest";
import { safeEqual } from "../src/util.ts";

describe("mcp-safeequal-nonstring", () => {
  test("mcp-safeequal-nonstring", () => {
    expect(safeEqual(null as never, "secret")).toBe(false);
    expect(safeEqual("secret", undefined as never)).toBe(false);
    expect(safeEqual("secret", "secret")).toBe(true);
    expect(safeEqual("secret", "other")).toBe(false);
  });
});
