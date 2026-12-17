import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-obscured", () => {
  test("plat-voip-obscured", () => {
    expect(isVoipLineType("obscured")).toBe(true);
    expect(isVoipLineType("obscured_number")).toBe(true);
    expect(isVoipLineType("obscurednumber")).toBe(true);
    expect(isVoipLineType(" Obscured Number ")).toBe(true);
    expect(isVoipLineType("obscured-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
