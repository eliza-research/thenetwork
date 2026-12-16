import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-homecity-city-by-the-bay", () => {
  test("plat-homecity-city-by-the-bay", () => {
    expect(homeCityOf("the City by the Bay")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
