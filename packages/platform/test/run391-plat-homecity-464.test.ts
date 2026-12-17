import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-464", () => {
  test("plat-homecity-464", () => {
    expect(homeCityOf("the 464")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
