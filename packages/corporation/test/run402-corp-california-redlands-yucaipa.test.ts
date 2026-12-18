import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-redlands-yucaipa", () => {
  test("corp-california-redlands-yucaipa", () => {
    expect(isCaliforniaCity("Redlands")).toBe(true);
    expect(isCaliforniaCity("Yucaipa")).toBe(true);
    expect(isCaliforniaCity("santa-monica")).toBe(true);
    expect(isCaliforniaCity("palo_alto")).toBe(true);
    expect(isCaliforniaCity("Redlands, AZ")).toBe(false);
    expect(isCaliforniaCity("Redlands, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
