import { describe, expect, test } from "vitest";
import { activitiesForTags } from "../src/packs/network/activities.ts";
describe("activitiesForTags", () => {
  test("a padded or capitalised tag still names its activities", () => {
    const ids = activitiesForTags([" Climbing ", ""]).map(a => a.id);
    expect(ids).toContain("bouldering");
  });
});
