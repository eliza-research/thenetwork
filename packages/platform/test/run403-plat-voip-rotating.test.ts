import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-rotating", () => {
  test("plat-voip-rotating", () => {
    expect(isVoipLineType("rotating")).toBe(true);
    expect(isVoipLineType("rotating_number")).toBe(true);
    expect(isVoipLineType("rotatingnumber")).toBe(true);
    expect(isVoipLineType(" Rotating Number ")).toBe(true);
    expect(isVoipLineType("rotating-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
