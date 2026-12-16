import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-voip-masked", () => {
  test("plat-voip-masked", () => {
    expect(isVoipLineType("masked")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
    expect(isVoipLineType("Masked")).toBe(true);
    expect(isVoipLineType(" masked ")).toBe(true);
    expect(isVoipLineType("masked-number")).toBe(true);
    expect(isVoipLineType("masked_number")).toBe(true);
  });
});
