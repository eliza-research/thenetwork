import { describe, expect, it } from "vitest";

import { hood, hoodForCity, transitMinutes } from "../src/packs/friendship/geo.ts";

describe("hoodForCity NYC borough", () => {
  it("keeps the real borough for core-alias neighborhoods", () => {
    expect(hoodForCity("nyc", "cobble hill")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "cobble hill")?.name).toBe("Gowanus / Park Slope");
    expect(hoodForCity("nyc", "lic")?.borough).toBe("Queens");
    expect(hoodForCity("nyc", "south bronx")?.borough).toBe("Bronx");
    expect(hoodForCity("nyc", "domino")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "dyker heights")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "st george")?.borough).toBe("Staten Island");
  });

  it("leaves table hits and Manhattan aliases unchanged", () => {
    expect(hoodForCity("nyc", "park slope")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "astoria")?.borough).toBe("Queens");
    expect(hoodForCity("nyc", "greenwich village")?.borough).toBe("Manhattan");
    expect(hoodForCity("nyc", "flatiron")?.borough).toBe("Manhattan");
    expect(hoodForCity("nyc", "nowhereville xyz")).toBeUndefined();
  });

  it("prices the borough crossing in transitMinutes", () => {
    const astoria = hood("Astoria")!;
    const parkSlope = hood("Park Slope")!;
    // Was 44 / 60 before the fix (Manhattan crossing price 0 / no ferry).
    expect(transitMinutes(hoodForCity("nyc", "cobble hill")!, astoria)).toBe(50);
    expect(transitMinutes(hoodForCity("nyc", "st george")!, astoria)).toBe(85);
    expect(transitMinutes(hoodForCity("nyc", "lic")!, parkSlope)).toBe(49);
    expect(transitMinutes(hoodForCity("nyc", "south bronx")!, parkSlope)).toBe(65);
  });
});
