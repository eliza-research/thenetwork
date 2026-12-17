import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-lancaster-palmdale", () => {
  test("corp-california-lancaster-palmdale", () => {
    expect(isCaliforniaCity("Lancaster")).toBe(true);
    expect(isCaliforniaCity("Palmdale")).toBe(true);
    expect(isCaliforniaCity("Palmdale")).toBe(true);
    expect(isCaliforniaCity("Lancaster, AZ")).toBe(false);
    expect(isCaliforniaCity("Lancaster, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
