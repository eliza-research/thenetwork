import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-homecity-gotham-windy", () => {
  test("plat-homecity-gotham-windy", () => {
    expect(homeCityOf("Gotham")).toBe("nyc");
    expect(homeCityOf("the Windy City")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
