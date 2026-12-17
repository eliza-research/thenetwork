import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-transient", () => {
  test("plat-voip-transient", () => {
    expect(isVoipLineType("transient")).toBe(true);
    expect(isVoipLineType("transient_number")).toBe(true);
    expect(isVoipLineType("transientnumber")).toBe(true);
    expect(isVoipLineType(" Transient Number ")).toBe(true);
    expect(isVoipLineType("transient-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
