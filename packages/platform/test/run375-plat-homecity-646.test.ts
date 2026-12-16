import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-646", () => {
  test("plat-homecity-646", () => {
    expect(homeCityOf("the 646")).toBe("nyc");
    expect(homeCityOf("New York")).toBe("nyc");
  });
});
