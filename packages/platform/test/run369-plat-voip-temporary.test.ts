import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-voip-temporary", () => {
  test("plat-voip-temporary", () => {
    expect(isVoipLineType("temporary")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
