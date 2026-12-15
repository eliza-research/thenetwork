import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-nicknames", () => {
  test("plat-homecity-nicknames", () => {
    expect(homeCityOf("the windy city")).toBe("chicago");
    expect(homeCityOf("big apple")).toBe("nyc");
    expect(homeCityOf("Chicago")).toBe("chicago");
    expect(homeCityOf("the magic city")).toBe("miami");
    expect(homeCityOf("the fog city")).toBe("sf");
  });
});
