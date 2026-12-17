import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";
import { isCaCity } from "../../mock-services/src/services/corp-missions.ts";

describe("corp-california-vacaville-fairfield", () => {
  test("corp-california-vacaville-fairfield", () => {
    expect(isCaliforniaCity("Vacaville")).toBe(true);
    expect(isCaliforniaCity("Fairfield")).toBe(true);
    expect(isCaliforniaCity("Fairfield")).toBe(true);
    expect(isCaliforniaCity("Vacaville, AZ")).toBe(false);
    expect(isCaliforniaCity("Vacaville, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
    expect(isCaliforniaCity("California_MO")).toBe(false);
    expect(isCaliforniaCity("California, MO")).toBe(false);
    expect(isCaliforniaCity("Fairfield, CT")).toBe(false);
    expect(isCaliforniaCity("  vACAville  ")).toBe(true);
    expect(isCaliforniaCity("san-francisco")).toBe(true);
    expect(isCaliforniaCity("LOS__ANGELES")).toBe(true);
    expect(isCaliforniaCity("San   Diego")).toBe(true);
    expect(isCaliforniaCity("")).toBe(false);
    for (const city of ["Vacaville", "Fairfield", "California_MO", "Vacaville, CA", "Fairfield, CT", "Austin", "Berkeley", "Palo Alto", "Santa Monica", "san-francisco", ""]) expect(isCaCity(city), city).toBe(isCaliforniaCity(city));
  });
});
