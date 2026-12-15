import { describe, expect, test } from "vitest";
import { EXCHANGE_HOUSING_MIN_MONTHLY_CENTS, MUNICIPAL_CHILDCARE_DIRECTORIES, MUNICIPAL_TRANSIT_DIRECTORIES } from "../src/exchange.ts";

describe("core-exchange-directories-frozen", () => {
  test("core-exchange-directories-frozen", () => {
    expect(Object.isFrozen(EXCHANGE_HOUSING_MIN_MONTHLY_CENTS)).toBe(true); expect(Object.isFrozen(MUNICIPAL_CHILDCARE_DIRECTORIES)).toBe(true); expect(Object.isFrozen(MUNICIPAL_TRANSIT_DIRECTORIES)).toBe(true);
    expect(EXCHANGE_HOUSING_MIN_MONTHLY_CENTS.nyc).toBe(70_000); expect(MUNICIPAL_TRANSIT_DIRECTORIES.nyc).toContain("mta.info");
  });
});
