import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-gilroy-morgan-hill", () => {
  test("corp-california-gilroy-morgan-hill", () => {
    expect(isCaliforniaCity("Gilroy")).toBe(true);
    expect(isCaliforniaCity("Morgan Hill")).toBe(true);
    expect(isCaliforniaCity("Morgan-Hill")).toBe(true);
    expect(isCaliforniaCity("Gilroy, AZ")).toBe(false);
    expect(isCaliforniaCity("Gilroy, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
