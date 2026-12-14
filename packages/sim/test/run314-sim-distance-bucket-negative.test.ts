import { describe, expect, test } from "vitest";
import { distanceBucket } from "../src/apps/slop/geo.ts";

describe("sim-distance-bucket-negative", () => {
  test("sim-distance-bucket-negative", () => {
    expect(distanceBucket(-3)).toBe("25+ mi");
    expect(distanceBucket(1)).toBe("under 2 mi");
    expect(distanceBucket(Number.NaN)).toBe("25+ mi");
  });
});
