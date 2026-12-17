import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-hanford-porterville", () => {
  test("corp-california-hanford-porterville", () => {
    expect(isCaliforniaCity("Hanford")).toBe(true);
    expect(isCaliforniaCity("Porterville")).toBe(true);
    expect(isCaliforniaCity("Porterville")).toBe(true);
    expect(isCaliforniaCity("Hanford, AZ")).toBe(false);
    expect(isCaliforniaCity("Hanford, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
