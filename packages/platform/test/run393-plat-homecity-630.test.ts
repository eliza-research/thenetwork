import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-630", () => {
  test("plat-homecity-630", () => {
    expect(homeCityOf("the 630")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
