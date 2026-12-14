import { describe, expect, test } from "vitest";
import { findNeighborhood, resolveCity } from "../src/cities.ts";

describe("hyphenated city and neighborhood names", () => {
  test("a hyphenated city name resolves like the spaced name", () => {
    expect(resolveCity("New-York")).toBe("nyc");
    expect(resolveCity("San-Francisco")).toBe("sf");
    expect(resolveCity("new york")).toBe("nyc");
    expect(resolveCity("New/York")).toBe("nyc");
  });

  test("a hyphenated neighborhood name finds the spaced neighborhood", () => {
    expect(findNeighborhood("chicago", "West-Loop")?.name).toBe(findNeighborhood("chicago", "West Loop")?.name);
    expect(findNeighborhood("chicago", "West-Loop")?.name).not.toBe("The Loop");
  });
});
