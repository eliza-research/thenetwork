import { describe, expect, it } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("isCaliforniaCity", () => {
  it("recognises major California cities without a state suffix", () => {
    for (const city of ["Fresno", "Long Beach", "Anaheim", "Riverside", "Irvine", "Pasadena", "Santa Barbara"]) {
      expect(isCaliforniaCity(city)).toBe(true);
    }
  });
  it("trusts an explicit state suffix over the city name", () => {
    expect(isCaliforniaCity("Fresno, CA")).toBe(true);
    expect(isCaliforniaCity("San Francisco, California")).toBe(true);
    expect(isCaliforniaCity("California, Missouri")).toBe(false);
    expect(isCaliforniaCity("Austin, TX")).toBe(false);
    expect(isCaliforniaCity("Kansas City, Missouri")).toBe(false);
  });
  it("keeps an explicit state authoritative before a ZIP or country", () => {
    expect(isCaliforniaCity("San Diego, CA 92101")).toBe(true);
    expect(isCaliforniaCity("Fresno, CA, USA")).toBe(true);
    expect(isCaliforniaCity("California, MO 65018")).toBe(false);
    expect(isCaliforniaCity("California, Missouri, USA")).toBe(false);
  });
  it("keeps the previous readings", () => {
    expect(isCaliforniaCity("sf")).toBe(true);
    expect(isCaliforniaCity("Los Angeles")).toBe(true);
    expect(isCaliforniaCity("nyc")).toBe(false);
    expect(isCaliforniaCity("")).toBe(false);
  });
});
