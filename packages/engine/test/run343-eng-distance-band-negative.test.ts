import { describe, expect, test } from "vitest";
import { distanceBand } from "../src/packs/dating/zips.ts";

describe("eng-distance-band-negative", () => {
  test("eng-distance-band-negative", () => {
    expect(distanceBand(-5)).toBe("25+ mi");
    expect(distanceBand(Number.NaN)).toBe("25+ mi");
    expect(distanceBand(1)).toBe("under 2 mi");
    expect(distanceBand(30)).toBe("25+ mi");
  });
});
