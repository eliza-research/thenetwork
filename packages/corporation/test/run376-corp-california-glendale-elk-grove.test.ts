import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-glendale-elk-grove", () => {
  test("corp-california-glendale-elk-grove", () => {
    expect(isCaliforniaCity("Glendale")).toBe(true);
    expect(isCaliforniaCity("Elk Grove")).toBe(true);
    expect(isCaliforniaCity("Elk-Grove")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
    expect(isCaliforniaCity("Glendale, AZ")).toBe(false);
    expect(isCaliforniaCity("Glendale, Arizona")).toBe(false);
    expect(isCaliforniaCity("Elk Grove, IL")).toBe(false);
    expect(isCaliforniaCity("Glendale, CA")).toBe(true);
  });
});
