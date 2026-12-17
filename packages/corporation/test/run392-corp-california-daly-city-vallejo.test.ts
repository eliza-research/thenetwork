import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-daly-city-vallejo", () => {
  test("corp-california-daly-city-vallejo", () => {
    expect(isCaliforniaCity("Daly City")).toBe(true);
    expect(isCaliforniaCity("Vallejo")).toBe(true);
    expect(isCaliforniaCity("Daly-City")).toBe(true);
    expect(isCaliforniaCity("Daly City, AZ")).toBe(false);
    expect(isCaliforniaCity("Daly City, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
