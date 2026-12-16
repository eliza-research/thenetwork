import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-voip-internet-phone", () => {
  test("plat-voip-internet-phone", () => {
    expect(isVoipLineType("internet_phone")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
