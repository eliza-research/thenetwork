import { describe, expect, test } from "vitest";
import { ACTIVITY_IDS, ADULT_PLAN_ACTIVITIES, FRIEND_ACTIVITIES, TEEN_PLAN_ACTIVITIES } from "../src/apps/friends/persona.ts";

describe("friend/adult/teen activity lists", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FRIEND_ACTIVITIES)).toBe(true);
    expect(Object.isFrozen(ADULT_PLAN_ACTIVITIES)).toBe(true);
    expect(Object.isFrozen(TEEN_PLAN_ACTIVITIES)).toBe(true);
    expect(Object.isFrozen(ACTIVITY_IDS)).toBe(true);
  });
});
