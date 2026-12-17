import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-tracy-manteca", () => {
  test("corp-california-tracy-manteca", () => {
    expect(isCaliforniaCity("Tracy")).toBe(true);
    expect(isCaliforniaCity("Manteca")).toBe(true);
    expect(isCaliforniaCity("Manteca")).toBe(true);
    expect(isCaliforniaCity("Tracy, AZ")).toBe(false);
    expect(isCaliforniaCity("Tracy, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
