import { describe, expect, test } from "vitest";
import { findNeighborhood } from "../src/cities.ts";

describe("geo-neighborhood-diacritic", () => {
  test("geo-neighborhood-diacritic", () => {
    expect(findNeighborhood("sf", "Noé Valley")?.name).toBe("Castro / Noe Valley");
    expect(findNeighborhood("sf", "Noe Valley")?.name).toBe("Castro / Noe Valley");
  });
});
