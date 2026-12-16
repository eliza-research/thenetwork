import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseHome } from "../src/accounts.ts";

describe("plat-homecity-305", () => {
  test("plat-homecity-305", () => {
    expect(homeCityOf("the 305")).toBe("miami");
    expect(homeCityOf("Miami")).toBe("miami");
  });
});
