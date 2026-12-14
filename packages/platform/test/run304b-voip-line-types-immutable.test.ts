import { describe, expect, test } from "vitest";
import { isVoipLineType, VOIP_LINE_TYPES } from "../src/accounts.ts";

describe("voip line types are immutable", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (VOIP_LINE_TYPES as Set<string>).delete("burner")).toThrow();
    expect(() => (VOIP_LINE_TYPES as Set<string>).add("mobile")).toThrow();
    expect(VOIP_LINE_TYPES.has("burner")).toBe(true);
    expect(isVoipLineType("burner")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
