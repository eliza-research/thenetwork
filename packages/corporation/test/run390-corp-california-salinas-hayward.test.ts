import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-salinas-hayward", () => {
  test("corp-california-salinas-hayward", () => {
    expect(isCaliforniaCity("Salinas")).toBe(true);
    expect(isCaliforniaCity("Hayward")).toBe(true);
    expect(isCaliforniaCity("Hayward")).toBe(true);
    expect(isCaliforniaCity("Salinas, AZ")).toBe(false);
    expect(isCaliforniaCity("Salinas, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
