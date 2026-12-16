import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-718", () => {
  test("plat-homecity-718", () => {
    expect(homeCityOf("the 718")).toBe("nyc");
    expect(homeCityOf("New York")).toBe("nyc");
  });
});
