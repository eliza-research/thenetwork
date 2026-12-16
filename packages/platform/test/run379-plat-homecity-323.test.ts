import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-323", () => {
  test("plat-homecity-323", () => {
    expect(homeCityOf("the 323")).toBe("la");
    expect(homeCityOf("Los Angeles")).toBe("la");
  });
});
