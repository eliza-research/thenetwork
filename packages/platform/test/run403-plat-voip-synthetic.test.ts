import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-synthetic", () => {
  test("plat-voip-synthetic", () => {
    expect(isVoipLineType("synthetic")).toBe(true);
    expect(isVoipLineType("synthetic_number")).toBe(true);
    expect(isVoipLineType("syntheticnumber")).toBe(true);
    expect(isVoipLineType(" Synthetic Number ")).toBe(true);
    expect(isVoipLineType("synthetic-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
