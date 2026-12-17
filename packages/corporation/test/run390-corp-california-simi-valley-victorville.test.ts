import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-simi-valley-victorville", () => {
  test("corp-california-simi-valley-victorville", () => {
    expect(isCaliforniaCity("Simi Valley")).toBe(true);
    expect(isCaliforniaCity("Victorville")).toBe(true);
    expect(isCaliforniaCity("Simi-Valley")).toBe(true);
    expect(isCaliforniaCity("Simi Valley, AZ")).toBe(false);
    expect(isCaliforniaCity("Simi Valley, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
