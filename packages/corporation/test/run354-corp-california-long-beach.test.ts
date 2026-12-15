import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-long-beach", () => {
  test("corp-california-long-beach", () => {
    expect(isCaliforniaCity("Long Beach")).toBe(true);
    expect(isCaliforniaCity("Riverside")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
