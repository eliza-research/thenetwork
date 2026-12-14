import { describe, expect, test } from "vitest";
import { canonicalNeighborhood } from "../src/geo.ts";

describe("network-canonical-neighborhood-punctuation", () => {
  test("network-canonical-neighborhood-punctuation", () => {
    expect(canonicalNeighborhood("Williamsburg.")?.name).toBe("Williamsburg");
    expect(canonicalNeighborhood(" williamsburg ")?.name).toBe("Williamsburg");
    expect(canonicalNeighborhood("Nowhereville.")).toBeUndefined();
  });
});
