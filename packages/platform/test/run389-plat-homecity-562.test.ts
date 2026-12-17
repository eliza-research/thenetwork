import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-562", () => {
  test("plat-homecity-562", () => {
    expect(homeCityOf("the 562")).toBe("la");
    expect(homeCityOf("Los Angeles")).toBe("la");
  });
});
