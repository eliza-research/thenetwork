import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-menifee-hemet", () => {
  test("corp-california-menifee-hemet", () => {
    expect(isCaliforniaCity("Menifee")).toBe(true);
    expect(isCaliforniaCity("Hemet")).toBe(true);
    expect(isCaliforniaCity("Hemet")).toBe(true);
    expect(isCaliforniaCity("Menifee, AZ")).toBe(false);
    expect(isCaliforniaCity("Menifee, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
