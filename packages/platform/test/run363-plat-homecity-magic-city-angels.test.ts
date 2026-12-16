import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-homecity-magic-city-angels", () => {
  test("plat-homecity-magic-city-angels", () => {
    expect(homeCityOf("Magic City")).toBe("miami");
    expect(homeCityOf("City of Angels")).toBe("la");
  });
});
