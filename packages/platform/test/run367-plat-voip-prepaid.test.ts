import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-voip-prepaid", () => {
  test("plat-voip-prepaid", () => {
    expect(isVoipLineType("prepaid")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
