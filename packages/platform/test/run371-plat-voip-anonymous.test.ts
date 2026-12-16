import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-voip-anonymous", () => {
  test("plat-voip-anonymous", () => {
    expect(isVoipLineType("anonymous")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
