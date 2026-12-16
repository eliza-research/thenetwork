import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-925", () => {
  test("plat-homecity-925", () => {
    expect(homeCityOf("the 925")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
