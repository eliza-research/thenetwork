import { describe, expect, test } from "vitest";
import { toE164 } from "../src/api/join.ts";

describe("ui-toe164-fullwidth-digits", () => {
  test("ui-toe164-fullwidth-digits", () => {
    expect(toE164("\uFF14\uFF11\uFF15-\uFF15\uFF15\uFF15-\uFF10\uFF11\uFF13\uFF12")).toBe("+14155550132");
    expect(toE164("415-555-0132")).toBe("+14155550132");
    expect(toE164("123")).toBeNull();
  });
});
