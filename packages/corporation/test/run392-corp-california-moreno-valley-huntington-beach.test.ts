import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-moreno-valley-huntington-beach", () => {
  test("corp-california-moreno-valley-huntington-beach", () => {
    expect(isCaliforniaCity("Moreno Valley")).toBe(true);
    expect(isCaliforniaCity("Huntington Beach")).toBe(true);
    expect(isCaliforniaCity("Moreno-Valley")).toBe(true);
    expect(isCaliforniaCity("Moreno Valley, AZ")).toBe(false);
    expect(isCaliforniaCity("Moreno Valley, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
