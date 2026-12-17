import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-oceanside-rancho-cucamonga", () => {
  test("corp-california-oceanside-rancho-cucamonga", () => {
    expect(isCaliforniaCity("Oceanside")).toBe(true);
    expect(isCaliforniaCity("Rancho Cucamonga")).toBe(true);
    expect(isCaliforniaCity("Rancho-Cucamonga")).toBe(true);
    expect(isCaliforniaCity("Oceanside, AZ")).toBe(false);
    expect(isCaliforniaCity("Oceanside, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
