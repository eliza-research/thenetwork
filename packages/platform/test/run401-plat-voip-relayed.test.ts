import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-relayed", () => {
  test("plat-voip-relayed", () => {
    expect(isVoipLineType("relayed")).toBe(true);
    expect(isVoipLineType("relayed_number")).toBe(true);
    expect(isVoipLineType("relayednumber")).toBe(true);
    expect(isVoipLineType(" Relayed Number ")).toBe(true);
    expect(isVoipLineType("relayed-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
