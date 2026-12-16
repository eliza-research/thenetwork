import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-fresno-bakersfield", () => {
  test("corp-california-fresno-bakersfield", () => {
    expect(isCaliforniaCity("Fresno")).toBe(true);
    expect(isCaliforniaCity("Bakersfield")).toBe(true);
    expect(isCaliforniaCity("Bakersfield")).toBe(true);
    expect(isCaliforniaCity("Fresno, AZ")).toBe(false);
    expect(isCaliforniaCity("Fresno, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
