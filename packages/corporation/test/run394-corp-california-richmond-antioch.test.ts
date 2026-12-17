import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-richmond-antioch", () => {
  test("corp-california-richmond-antioch", () => {
    expect(isCaliforniaCity("Richmond")).toBe(true);
    expect(isCaliforniaCity("Antioch")).toBe(true);
    expect(isCaliforniaCity("Antioch")).toBe(true);
    expect(isCaliforniaCity("Richmond, AZ")).toBe(false);
    expect(isCaliforniaCity("Richmond, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
