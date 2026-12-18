import { describe, expect, test } from "vitest";
import { distanceBucket } from "../src/apps/love/geo.ts";

describe("distanceBucket", () => {
  test("a negative or NaN distance does not read as the closest bucket", () => {
    expect(distanceBucket(-1)).toBe("25+ mi");
    expect(distanceBucket(Number.NaN)).toBe("25+ mi");
  });

  test("real distances keep their buckets", () => {
    expect(distanceBucket(0)).toBe("under 2 mi");
    expect(distanceBucket(1.9)).toBe("under 2 mi");
    expect(distanceBucket(2)).toBe("2-5 mi");
    expect(distanceBucket(24.9)).toBe("10-25 mi");
    expect(distanceBucket(Number.POSITIVE_INFINITY)).toBe("25+ mi");
  });
});
