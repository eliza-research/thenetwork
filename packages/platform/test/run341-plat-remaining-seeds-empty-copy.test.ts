import { describe, expect, test } from "vitest";
import { remainingVenueSeeds } from "../src/venue-store.ts";

describe("plat-remaining-seeds-empty-copy", () => {
  test("plat-remaining-seeds-empty-copy", () => {
    const seeds: never[] = []; const out = remainingVenueSeeds([], seeds);
    expect(out).toEqual([]); expect(out).not.toBe(seeds);
    expect(remainingVenueSeeds([], [{ id: "s1" } as never]).map(v => v.id)).toEqual(["s1"]);
  });
});
