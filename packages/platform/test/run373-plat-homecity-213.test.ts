import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-homecity-213", () => {
  test("plat-homecity-213", () => {
    expect(homeCityOf("the 213")).toBe("la");
    expect(homeCityOf("Los Angeles")).toBe("la");
  });
});
