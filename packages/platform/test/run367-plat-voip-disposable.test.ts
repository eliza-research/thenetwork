import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-voip-disposable", () => {
  test("plat-voip-disposable", () => {
    expect(isVoipLineType("disposable")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
