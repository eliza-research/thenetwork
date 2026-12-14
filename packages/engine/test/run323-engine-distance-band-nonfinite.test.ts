import { describe, expect, test } from "vitest";
import { distanceBand } from "../src/packs/dating/zips.ts";

describe("engine-distance-band-nonfinite", () => {
  test("engine-distance-band-nonfinite", () => {
    expect(distanceBand(-1)).toBe("25+ mi");
    expect(distanceBand(NaN)).toBe("25+ mi");
    expect(distanceBand(1)).toBe("under 2 mi");
  });
});
