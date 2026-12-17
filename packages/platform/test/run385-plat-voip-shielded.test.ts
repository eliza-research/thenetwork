import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-shielded", () => {
  test("plat-voip-shielded", () => {
    expect(isVoipLineType("shielded")).toBe(true);
    expect(isVoipLineType("shielded_number")).toBe(true);
    expect(isVoipLineType("shieldednumber")).toBe(true);
    expect(isVoipLineType(" Shielded Number ")).toBe(true);
    expect(isVoipLineType("shielded-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
