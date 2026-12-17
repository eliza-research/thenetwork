import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-708", () => {
  test("plat-homecity-708", () => {
    expect(homeCityOf("the 708")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
