import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-spoofed", () => {
  test("plat-voip-spoofed", () => {
    expect(isVoipLineType("spoofed")).toBe(true);
    expect(isVoipLineType("spoofed_number")).toBe(true);
    expect(isVoipLineType("spoofednumber")).toBe(true);
    expect(isVoipLineType(" Spoofed Number ")).toBe(true);
    expect(isVoipLineType("spoofed-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
