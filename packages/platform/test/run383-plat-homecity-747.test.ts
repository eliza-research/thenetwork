import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-747", () => {
  test("plat-homecity-747", () => {
    expect(homeCityOf("the 747")).toBe("la");
    expect(homeCityOf("Los Angeles")).toBe("la");
  });
});
