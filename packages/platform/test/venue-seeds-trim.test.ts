import { describe, expect, test } from "vitest";
import { remainingVenueSeeds } from "../src/venue-store.ts";
describe("remainingVenueSeeds", () => {
  test("a padded stored id suppresses its seed and duplicate seeds return once", () => {
    const stored = [{ id: " v1 " }] as never[];
    const seeds = [{ id: "v1" }, { id: " v2 " }, { id: "v2" }, { id: "v3" }] as never[];
    expect(remainingVenueSeeds(stored, seeds).map((v: { id: string }) => v.id.trim())).toEqual(["v2", "v3"]);
  });
});
