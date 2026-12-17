import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-645", () => {
  test("plat-homecity-645", () => {
    expect(homeCityOf("the 645")).toBe("miami");
    expect(homeCityOf("Miami")).toBe("miami");
  });
});
