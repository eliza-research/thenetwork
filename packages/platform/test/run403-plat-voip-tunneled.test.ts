import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-tunneled", () => {
  test("plat-voip-tunneled", () => {
    expect(isVoipLineType("tunneled")).toBe(true);
    expect(isVoipLineType("tunneled_number")).toBe(true);
    expect(isVoipLineType("tunnelednumber")).toBe(true);
    expect(isVoipLineType(" Tunneled Number ")).toBe(true);
    expect(isVoipLineType("tunneled-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
