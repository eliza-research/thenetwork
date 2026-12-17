import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-digital", () => {
  test("plat-voip-digital", () => {
    expect(isVoipLineType("digital")).toBe(true);
    expect(isVoipLineType("digital_number")).toBe(true);
    expect(isVoipLineType("digitalnumber")).toBe(true);
    expect(isVoipLineType(" Digital Number ")).toBe(true);
    expect(isVoipLineType("digital-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
