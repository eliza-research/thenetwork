import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-224", () => {
  test("plat-homecity-224", () => {
    expect(homeCityOf("the 224")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
