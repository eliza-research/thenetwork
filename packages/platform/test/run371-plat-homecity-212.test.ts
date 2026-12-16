import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-homecity-212", () => {
  test("plat-homecity-212", () => {
    expect(homeCityOf("the 212")).toBe("nyc");
    expect(homeCityOf("New York")).toBe("nyc");
  });
});
