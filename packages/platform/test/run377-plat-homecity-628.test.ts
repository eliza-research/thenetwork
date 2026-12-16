import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-628", () => {
  test("plat-homecity-628", () => {
    expect(homeCityOf("the 628")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
