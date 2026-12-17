import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-roseville-visalia", () => {
  test("corp-california-roseville-visalia", () => {
    expect(isCaliforniaCity("Roseville")).toBe(true);
    expect(isCaliforniaCity("Visalia")).toBe(true);
    expect(isCaliforniaCity("Visalia")).toBe(true);
    expect(isCaliforniaCity("Roseville, AZ")).toBe(false);
    expect(isCaliforniaCity("Roseville, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
