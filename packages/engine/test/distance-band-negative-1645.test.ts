import { describe, expect, test } from "vitest";
import { distanceBand } from "../src/packs/love/zips.ts";

describe("distanceBand invalid distance", () => {
  test("a negative distance does not read as the closest band", () => {
    expect(distanceBand(-1)).toBe("25+ mi");
    expect(distanceBand(Number.NaN)).toBe("25+ mi");
    expect(distanceBand(Number.POSITIVE_INFINITY)).toBe("25+ mi");
  });

  test("ordinary distances band as before", () => {
    expect(distanceBand(0)).toBe("under 2 mi");
    expect(distanceBand(1.9)).toBe("under 2 mi");
    expect(distanceBand(2)).toBe("2-5 mi");
    expect(distanceBand(7)).toBe("5-10 mi");
    expect(distanceBand(30)).toBe("25+ mi");
  });
});
