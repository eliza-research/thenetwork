import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-754", () => {
  test("plat-homecity-754", () => {
    expect(homeCityOf("the 754")).toBe("miami");
    expect(homeCityOf("Miami")).toBe("miami");
  });
});
