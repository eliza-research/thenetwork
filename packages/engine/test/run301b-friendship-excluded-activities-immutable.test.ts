import { describe, expect, test } from "vitest";
import { FRIENDSHIP_EXCLUDED_ACTIVITIES, FRIENDS_EXCLUDED_ACTIVITIES } from "../src/packs/friendship/geo.ts";

describe("friendship excluded activities are immutable", () => {
  test("the work-flavoured exclusion cannot be removed through the export", () => {
    expect(() => (FRIENDSHIP_EXCLUDED_ACTIVITIES as Set<string>).delete("tech_meetup")).toThrow();
    expect(FRIENDSHIP_EXCLUDED_ACTIVITIES.has("tech_meetup")).toBe(true);
    expect(FRIENDS_EXCLUDED_ACTIVITIES).toBe(FRIENDSHIP_EXCLUDED_ACTIVITIES);
  });
});
