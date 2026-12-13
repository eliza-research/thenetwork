import { describe, expect, test } from "vitest";
import { findNeighborhood, resolveCity } from "../src/cities.ts";
describe("cities hyphenated spellings", () => {
  test("hyphen and space spellings resolve alike", () => {
    expect(findNeighborhood("chicago", "west-loop")?.name).toBe("West Loop / Fulton Market");
    expect(findNeighborhood("nyc", "upper-west-side")?.name).toBe("Upper West Side");
    expect(resolveCity("san-francisco")).toBe("sf");
  });
  test("controls: spaced spellings and unknowns unchanged", () => {
    expect(findNeighborhood("chicago", "west loop")?.name).toBe("West Loop / Fulton Market");
    expect(findNeighborhood("chicago", "nowheresville")).toBeUndefined();
  });
});
