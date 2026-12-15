import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-fha-childless-couples", () => {
  test("core-exchange-fha-childless-couples", () => {
    { expect(checkFhaCompliance("Sunny room, no couples please", "housing_room" as never).ok).toBe(false); expect(checkFhaCompliance("Childless only building", "housing_room" as never).ok).toBe(false); expect(checkFhaCompliance("No mothers, quiet house", "housing_room" as never).violations).toContain("fha_familial_status"); }
    { expect(checkFhaCompliance("Couples welcome, sunny room", "housing_room" as never).ok).toBe(true); }
  });
});
