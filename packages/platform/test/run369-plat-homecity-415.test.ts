import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-homecity-415", () => {
  test("plat-homecity-415", () => {
    expect(homeCityOf("the 415")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
