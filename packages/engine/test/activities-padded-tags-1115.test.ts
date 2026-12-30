import { describe, expect, test } from "vitest";
import { activitiesForTags } from "../src/packs/network/activities.ts";

describe("activitiesForTags", () => {
  test("a padded or capitalised tag resolves the same activities as the bare tag", () => {
    const bare = activitiesForTags(["cooking"]).map(a => a.id);
    expect(bare.length).toBeGreaterThan(0);
    expect(activitiesForTags([" Cooking "]).map(a => a.id)).toEqual(bare);
    expect(activitiesForTags(["  "])).toEqual([]);
  });
});
