import { describe, expect, test } from "vitest";
import { canonicalNeighborhood } from "../src/geo.ts";

describe("net-neighborhood-hyphen-space", () => {
  test("net-neighborhood-hyphen-space", () => {
    expect(canonicalNeighborhood("park-slope")?.name).toBe("Park Slope");
    expect(canonicalNeighborhood("Bed-Stuy")?.name).toBe("Bed-Stuy");
  });
});
