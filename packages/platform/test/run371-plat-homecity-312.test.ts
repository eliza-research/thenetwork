import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-homecity-312", () => {
  test("plat-homecity-312", () => {
    expect(homeCityOf("the 312")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
