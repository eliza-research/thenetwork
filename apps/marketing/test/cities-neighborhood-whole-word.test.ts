import { describe, expect, test } from "vitest";
import { detectCityNeighborhood } from "../src/cities.ts";

describe("detectCityNeighborhood whole-word matching", () => {
  test("short patterns do not match inside other words", () => {
    expect(detectCityNeighborhood("la", "I have a plan for Saturday")).toBeUndefined();
    expect(detectCityNeighborhood("la", "that place is available lately")).toBeUndefined();
    expect(detectCityNeighborhood("sf", "please transfer the file")).toBeUndefined();
    expect(detectCityNeighborhood("sf", "the commission met yesterday")).toBeUndefined();
    expect(detectCityNeighborhood("chicago", "we had chicken and rice")).toBeUndefined();
    expect(detectCityNeighborhood("chicago", "the machine is broken")).toBeUndefined();
  });

  test("whole-word mentions still match", () => {
    expect(detectCityNeighborhood("la", "I live in LA")).toBe("Los Angeles");
    expect(detectCityNeighborhood("la", "near silver lake")).toBe("Silver Lake / Echo Park");
    expect(detectCityNeighborhood("sf", "based in SF")).toBe("San Francisco");
    expect(detectCityNeighborhood("sf", "in the mission")).toBe("Mission / Dolores");
    expect(detectCityNeighborhood("chicago", "moving to chi")).toBe("Chicago");
    expect(detectCityNeighborhood("nyc", "meet at st. marks")).toBe("East Village");
  });
});
