import { describe, expect, test } from "vitest";
import { homeCityOf } from "../src/accounts.ts";

describe("plat-homecity-408-bay-area-bucket", () => {
  test("plat-homecity-408-bay-area-bucket", () => {
    expect(homeCityOf("the 408")).toBe("sf");
    expect(homeCityOf("San Francisco")).toBe("sf");
  });
});
