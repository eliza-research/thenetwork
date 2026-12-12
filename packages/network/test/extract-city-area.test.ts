import { describe, expect, it } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood city-scoped neighborhood resolution", () => {
  it("resolves cross-city colliding neighborhood aliases against ctx.city instead of another city", () => {
    expect(validateUnderstood({ area: "FiDi" }, { city: "nyc" }).area).toBe("Financial District / Seaport");
    expect(validateUnderstood({ area: "Financial District" }, { city: "nyc" }).area).toBe("Financial District / Seaport");
    expect(validateUnderstood({ area: "FiDi" }, { city: "sf" }).area).toBe("Embarcadero / FiDi");
    expect(validateUnderstood({ area: "Chinatown" }, { city: "la" }).area).toBe("Arts District / DTLA");
    expect(validateUnderstood({ area: "Midtown" }, { city: "miami" }).area).toBe("Design District / Midtown");
    expect(validateUnderstood({ area: "Edgewater" }, { city: "miami" }).area).toBe("Wynwood");
    expect(validateUnderstood({ area: "Edgewater" }, { city: "chicago" }).area).toBe("Uptown");
  });
});

describe("validateUnderstood targetCity", () => {
  it("accepts city names with non-ASCII letters", () => {
    for (const city of ["São Paulo", "München", "Łódź", "Zürich", "Montréal", "Sa\u0303o Paulo"]) {
      expect(validateUnderstood({ targetCity: city }).targetCity).toBe(city);
    }
  });

  it("still rejects digits, symbols, and single letters", () => {
    for (const city of ["Austin123", "Austin!", "-Austin", "A"]) {
      expect(() => validateUnderstood({ targetCity: city })).toThrow("bad_target_city");
    }
    expect(validateUnderstood({ targetCity: "San Antonio" }).targetCity).toBe("San Antonio");
    expect(validateUnderstood({ targetCity: "Winston-Salem" }).targetCity).toBe("Winston-Salem");
  });
});
