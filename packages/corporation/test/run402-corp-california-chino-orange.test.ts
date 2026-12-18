import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-chino-orange", () => {
  test("corp-california-chino-orange", () => {
    expect(isCaliforniaCity("Chino")).toBe(true);
    expect(isCaliforniaCity("Orange")).toBe(true);
    expect(isCaliforniaCity("Orange")).toBe(true);
    expect(isCaliforniaCity("Chino, AZ")).toBe(false);
    expect(isCaliforniaCity("Chino, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
    expect(isCaliforniaCity("Chino CA")).toBe(true);
    expect(isCaliforniaCity("Orange CA")).toBe(true);
    expect(isCaliforniaCity("orange county")).toBe(true);
    expect(isCaliforniaCity("Austin TX")).toBe(false);
  });
});
