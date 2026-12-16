import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-917", () => {
  test("plat-homecity-917", () => {
    expect(homeCityOf("the 917")).toBe("nyc");
    expect(homeCityOf("New York")).toBe("nyc");
  });
});
