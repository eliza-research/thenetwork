import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-pasadena-santa-rosa", () => {
  test("corp-california-pasadena-santa-rosa", () => {
    expect(isCaliforniaCity("Pasadena")).toBe(true);
    expect(isCaliforniaCity("Santa Rosa")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
    expect(isCaliforniaCity("Pasadena CA")).toBe(true);
    expect(isCaliforniaCity("Santa Rosa CA")).toBe(true);
    expect(isCaliforniaCity("Torrance CA")).toBe(true);
    expect(isCaliforniaCity("Sunnyvale CA")).toBe(true);
    expect(isCaliforniaCity("Pomona CA")).toBe(true);
    expect(isCaliforniaCity("Hayward CA")).toBe(true);
    expect(isCaliforniaCity("Pasadena, Texas")).toBe(false);
  });
});
