import { describe, expect, test } from "vitest";
import { safeEqual } from "../src/util.ts";

describe("mcp-safeequal-empty-secrets", () => {
  test("mcp-safeequal-empty-secrets", () => {
    expect(safeEqual("", "")).toBe(false); expect(safeEqual("abc", "abc")).toBe(true); expect(safeEqual("abc", "abd")).toBe(false);
  });
});
