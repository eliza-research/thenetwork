import { describe, expect, test } from "vitest";
import { findNeighborhood, resolveCity } from "../src/cities.ts";
describe("city hyphenated spellings", () => {
  test("hyphenated city and neighborhood spellings resolve", () => {
    expect(resolveCity("new-york")).toBe("nyc");
    expect(resolveCity("san-francisco")).toBe("sf");
    expect(findNeighborhood("chicago", "west-loop")?.name).toBe("West Loop");
    expect(resolveCity("new york")).toBe("nyc");
  });
});
