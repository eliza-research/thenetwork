import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-872", () => {
  test("plat-homecity-872", () => {
    expect(homeCityOf("the 872")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
