import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-305b", () => {
  test("plat-homecity-305b", () => {
    expect(homeCityOf("the 561")).toBe("miami");
    expect(homeCityOf("Miami")).toBe("miami");
  });
});
