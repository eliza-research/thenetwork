import { describe, expect, test } from "vitest";
import { isVoipLineType, VOIP_LINE_TYPES } from "../src/accounts.ts";

describe("plat-voip-line-types-locked", () => {
  test("plat-voip-line-types-locked", () => {
    expect(() => (VOIP_LINE_TYPES as Set<string>).delete("virtual")).toThrow(); expect(isVoipLineType("virtual")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false); expect(VOIP_LINE_TYPES.has("burner")).toBe(true);
  });
});
