import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-408", () => {
  test("plat-homecity-408", () => {
    expect(homeCityOf("the 408")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
