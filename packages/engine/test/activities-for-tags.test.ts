import { describe, expect, test } from "vitest";
import { activitiesForTags } from "../src/packs/network/activities.ts";

describe("activitiesForTags", () => {
  test("a listed volunteer shift resolves to the activity matching most of its tags", () => {
    // The planner takes the first activity for a public event, so a park cleanup
    // must not become a food bank shift (which also raises the age floor to 18).
    expect(activitiesForTags(["volunteering", "gardening", "dogs"])[0]?.id).toBe("park_cleanup");
    expect(activitiesForTags(["volunteering", "gardening"])[0]?.id).toBe("park_cleanup");
  });

  test("ties keep taxonomy order and unmatched tags return nothing", () => {
    expect(activitiesForTags(["volunteering"]).map(a => a.id))
      .toEqual(["food_bank_shift", "park_cleanup", "community_garden"]);
    expect(activitiesForTags(["no-such-tag"])).toEqual([]);
  });
});
