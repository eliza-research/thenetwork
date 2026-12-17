import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-657", () => {
  test("plat-homecity-657", () => {
    expect(homeCityOf("the 657")).toBe("la");
    expect(homeCityOf("Los Angeles")).toBe("la");
    expect(homeCityOf("The 657")).toBe("la");
    expect(homeCityOf("  THE 657  ")).toBe("la");
  });
});
