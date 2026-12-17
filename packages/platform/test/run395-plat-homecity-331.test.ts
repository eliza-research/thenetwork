import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-331", () => {
  test("plat-homecity-331", () => {
    expect(homeCityOf("the 331")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
    expect(homeCityOf("The 331")).toBe("chicago");
    expect(homeCityOf("  THE 331  ")).toBe("chicago");
  });
});
