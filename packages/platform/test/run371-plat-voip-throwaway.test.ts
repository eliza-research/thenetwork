import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-voip-throwaway", () => {
  test("plat-voip-throwaway", () => {
    expect(isVoipLineType("throwaway")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
