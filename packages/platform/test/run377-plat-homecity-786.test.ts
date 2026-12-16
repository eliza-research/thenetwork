import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType } from "../src/accounts.ts";

describe("plat-homecity-786", () => {
  test("plat-homecity-786", () => {
    expect(homeCityOf("the 786")).toBe("miami");
    expect(homeCityOf("Miami")).toBe("miami");
  });
});
