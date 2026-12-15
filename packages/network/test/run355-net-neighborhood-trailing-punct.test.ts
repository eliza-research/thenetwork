import { describe, expect, test } from "vitest";
import { canonicalNeighborhood } from "../src/geo.ts";

describe("net-neighborhood-trailing-punct", () => {
  test("net-neighborhood-trailing-punct", () => {
    expect(canonicalNeighborhood("Astoria.")?.name).toBe("Astoria");
    expect(canonicalNeighborhood("astoria")?.name).toBe("Astoria");
    expect(canonicalNeighborhood("nowhereville")).toBeUndefined();
  });
});
