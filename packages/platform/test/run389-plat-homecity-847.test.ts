import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-847", () => {
  test("plat-homecity-847", () => {
    expect(homeCityOf("the 847")).toBe("chicago");
    expect(homeCityOf("Chicago")).toBe("chicago");
  });
});
