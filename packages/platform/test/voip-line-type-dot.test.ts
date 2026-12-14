import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("isVoipLineType dot-separated carrier values", () => {
  test("a dot separates words like a space or hyphen", () => {
    expect(isVoipLineType("toll.free")).toBe(true);
    expect(isVoipLineType("Toll.Free")).toBe(true);
    expect(isVoipLineType("burner.")).toBe(true);
    expect(isVoipLineType("virtual.")).toBe(true);
  });

  test("ordinary line types stay non-VoIP", () => {
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType("toll")).toBe(false);
    expect(isVoipLineType("free")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
  });
});
