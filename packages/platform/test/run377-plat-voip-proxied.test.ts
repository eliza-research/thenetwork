import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-voip-proxied", () => {
  test("plat-voip-proxied", () => {
    expect(isVoipLineType("proxied")).toBe(true);
    expect(isVoipLineType("proxied_number")).toBe(true);
    expect(isVoipLineType("proxiednumber")).toBe(true);
    expect(isVoipLineType(" Proxied Number ")).toBe(true);
    expect(isVoipLineType("proxied-number")).toBe(true);
    expect(isVoipLineType("mobile")).toBe(false);
  });
});
