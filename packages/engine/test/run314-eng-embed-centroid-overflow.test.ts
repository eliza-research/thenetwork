import { describe, expect, test } from "vitest";
import { centroid } from "../src/embed.ts";

describe("eng-embed-centroid-overflow", () => {
  test("eng-embed-centroid-overflow", () => {
    const v = centroid([[1e308, 1e308]], 2);
    expect(v[0]).toBeCloseTo(Math.SQRT1_2);
    expect(v[1]).toBeCloseTo(Math.SQRT1_2);
    expect(centroid([[3, 4]], 2)).toEqual([0.6, 0.8]);
  });
});
