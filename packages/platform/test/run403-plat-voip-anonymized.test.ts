import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-anonymized", () => {
  test("plat-voip-anonymized", () => {
    expect(isVoipLineType("anonymized")).toBe(true);
    expect(isVoipLineType("anonymized_number")).toBe(true);
    expect(isVoipLineType("anonymizednumber")).toBe(true);
    expect(isVoipLineType(" Anonymized Number ")).toBe(true);
    expect(isVoipLineType("anonymized-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
