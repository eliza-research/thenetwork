import { describe, expect, test } from "vitest";
import { canonicalNeighborhood } from "../src/geo.ts";

describe("canonicalNeighborhood punctuation variants", () => {
  test("a punctuation variant of an area name resolves to the canonical neighborhood", () => {
    expect(canonicalNeighborhood("Bed Stuy")?.name).toBe("Bed-Stuy");
    expect(canonicalNeighborhood("Hells Kitchen")?.name).toBe("Hell's Kitchen");
    expect(canonicalNeighborhood("St George")?.name).toBe("St. George");
  });

  test("canonical spellings, case variants, and unknown areas are unchanged", () => {
    expect(canonicalNeighborhood("bed-stuy")?.name).toBe("Bed-Stuy");
    expect(canonicalNeighborhood("Hell’s Kitchen")?.name).toBe("Hell's Kitchen");
    expect(canonicalNeighborhood("  park   slope ")?.name).toBe("Park Slope");
    expect(canonicalNeighborhood("Nowhereville")).toBeUndefined();
    expect(canonicalNeighborhood(undefined)).toBeUndefined();
  });
});
