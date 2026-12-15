import { describe, expect, test } from "vitest";
import { activitiesForTags } from "../src/packs/network/activities.ts";

describe("eng-activities-for-tags-padded", () => {
  test("eng-activities-for-tags-padded", () => {
    expect(activitiesForTags([" Chess "]).map(a => a.id)).toEqual(activitiesForTags(["chess"]).map(a => a.id));
    expect(activitiesForTags([" Chess "]).length).toBeGreaterThan(0);
    expect(activitiesForTags(["  "])).toEqual([]);
  });
});
