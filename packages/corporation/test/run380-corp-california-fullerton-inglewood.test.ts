import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-fullerton-inglewood", () => {
  test("corp-california-fullerton-inglewood", () => {
    expect(isCaliforniaCity("Fullerton")).toBe(true);
    expect(isCaliforniaCity("Inglewood")).toBe(true);
    expect(isCaliforniaCity("Inglewood")).toBe(true);
    expect(isCaliforniaCity("Fullerton, AZ")).toBe(false);
    expect(isCaliforniaCity("Fullerton, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
