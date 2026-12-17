import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-vacaville-fairfield", () => {
  test("corp-california-vacaville-fairfield", () => {
    expect(isCaliforniaCity("Vacaville")).toBe(true);
    expect(isCaliforniaCity("Fairfield")).toBe(true);
    expect(isCaliforniaCity("Fairfield")).toBe(true);
    expect(isCaliforniaCity("Vacaville, AZ")).toBe(false);
    expect(isCaliforniaCity("Vacaville, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
