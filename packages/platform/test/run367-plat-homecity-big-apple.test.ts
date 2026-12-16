import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseHome } from "../src/accounts.ts";

describe("plat-homecity-big-apple", () => {
  test("plat-homecity-big-apple", () => {
    expect(homeCityOf("the Big Apple")).toBe("nyc");
    expect(homeCityOf("New York")).toBe("nyc");
  });
});
