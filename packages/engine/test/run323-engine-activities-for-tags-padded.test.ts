import { describe, expect, test } from "vitest";
import { activitiesForTags } from "../src/packs/network/activities.ts";

describe("engine-activities-for-tags-padded", () => {
  test("engine-activities-for-tags-padded", () => {
    expect(activitiesForTags([" Running "]).map(a => a.id)).toContain("group_run");
    expect(activitiesForTags(["running"]).map(a => a.id)).toContain("group_run");
    expect(activitiesForTags(["  "])).toEqual([]);
  });
});
