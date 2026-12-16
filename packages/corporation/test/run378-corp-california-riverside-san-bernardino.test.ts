import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-riverside-san-bernardino", () => {
  test("corp-california-riverside-san-bernardino", () => {
    expect(isCaliforniaCity("Riverside")).toBe(true);
    expect(isCaliforniaCity("San Bernardino")).toBe(true);
    expect(isCaliforniaCity("San-Bernardino")).toBe(true);
    expect(isCaliforniaCity("Riverside, AZ")).toBe(false);
    expect(isCaliforniaCity("Riverside, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
