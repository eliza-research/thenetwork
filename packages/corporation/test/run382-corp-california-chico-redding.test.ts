import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-chico-redding", () => {
  test("corp-california-chico-redding", () => {
    expect(isCaliforniaCity("Chico")).toBe(true);
    expect(isCaliforniaCity("Redding")).toBe(true);
    expect(isCaliforniaCity("Redding")).toBe(true);
    expect(isCaliforniaCity("Chico, AZ")).toBe(false);
    expect(isCaliforniaCity("Chico, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
