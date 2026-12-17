import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-merced-madera", () => {
  test("corp-california-merced-madera", () => {
    expect(isCaliforniaCity("Merced")).toBe(true);
    expect(isCaliforniaCity("Madera")).toBe(true);
    expect(isCaliforniaCity("Madera")).toBe(true);
    expect(isCaliforniaCity("Merced, AZ")).toBe(false);
    expect(isCaliforniaCity("Merced, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
