import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-untracked", () => {
  test("plat-voip-untracked", () => {
    expect(isVoipLineType("untracked")).toBe(true);
    expect(isVoipLineType("untracked_number")).toBe(true);
    expect(isVoipLineType("untrackednumber")).toBe(true);
    expect(isVoipLineType(" Untracked Number ")).toBe(true);
    expect(isVoipLineType("untracked-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
