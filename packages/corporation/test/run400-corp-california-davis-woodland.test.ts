import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-davis-woodland", () => {
  test("corp-california-davis-woodland", () => {
    expect(isCaliforniaCity("Davis")).toBe(true);
    expect(isCaliforniaCity("Woodland")).toBe(true);
    expect(isCaliforniaCity("Woodland")).toBe(true);
    expect(isCaliforniaCity("Davis, AZ")).toBe(false);
    expect(isCaliforniaCity("Davis, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
