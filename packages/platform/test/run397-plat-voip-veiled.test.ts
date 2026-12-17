import { describe, expect, test } from "vitest";
import { isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-veiled", () => {
  test("plat-voip-veiled", () => {
    expect(isVoipLineType("veiled")).toBe(true);
    expect(isVoipLineType("veiled_number")).toBe(true);
    expect(isVoipLineType("veilednumber")).toBe(true);
    expect(isVoipLineType(" Veiled Number ")).toBe(true);
    expect(isVoipLineType("veiled-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("landline")).toBe(false);
    expect(isVoipLineType(null)).toBe(false);
    expect(isVoipLineType(undefined)).toBe(false);
    expect(isVoipLineType("")).toBe(false);
  });
});
