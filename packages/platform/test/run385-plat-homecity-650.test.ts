import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-650", () => {
  test("plat-homecity-650", () => {
    expect(homeCityOf("the 650")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
