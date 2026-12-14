import { describe, expect, test } from "vitest";
import { gigWindowOk } from "../src/packs/business/gig.ts";

describe("business-gigwindow-worker-inverted", () => {
  test("business-gigwindow-worker-inverted", () => {
    const now = 0;
    const g = { windowStart: 0, windowEnd: 14_400_000 } as never;
    const wk = { availStart: 10_800_000, availEnd: 1_800_000 } as never;
    expect(gigWindowOk(wk, g, now)).toBe(false);
  });
});
