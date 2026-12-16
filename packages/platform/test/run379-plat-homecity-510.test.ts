import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-510", () => {
  test("plat-homecity-510", () => {
    expect(homeCityOf("the 510")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
