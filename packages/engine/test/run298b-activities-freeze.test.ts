import { describe, expect, test } from "vitest";
import { ACTIVITIES, activitiesForTags } from "../src/packs/network/activities.ts";

describe("ACTIVITIES freeze", () => {
  test("the definitions are frozen and still match by tag", () => {
    expect(Object.isFrozen(ACTIVITIES)).toBe(true);
    expect(ACTIVITIES.every((a) => Object.isFrozen(a) && Object.isFrozen(a.tags) && Object.isFrozen(a.groupSize) && Object.isFrozen(a.dayparts))).toBe(true);
    expect(activitiesForTags(["climbing"]).map((a) => a.id)).toContain("bouldering");
    expect(ACTIVITIES.find((a) => a.id === "wine_bar")?.ageMin).toBe(21);
  });
});
