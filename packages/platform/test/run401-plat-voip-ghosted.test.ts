import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-ghosted", () => {
  test("plat-voip-ghosted", () => {
    expect(isVoipLineType("ghosted")).toBe(true);
    expect(isVoipLineType("ghosted_number")).toBe(true);
    expect(isVoipLineType("ghostednumber")).toBe(true);
    expect(isVoipLineType(" Ghosted Number ")).toBe(true);
    expect(isVoipLineType("ghosted-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
