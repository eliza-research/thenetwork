import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-341", () => {
  test("plat-homecity-341", () => {
    expect(homeCityOf("the 341")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
