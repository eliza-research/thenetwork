import { describe, expect, test } from "vitest";
import { ACTIVITY_IDS, ADVERSARY_KINDS, FRIEND_ACTIVITIES, FRIENDS_DEFAULTS, FRIENDS_WORLD_DATE } from "../src/apps/friends/persona.ts";

describe("sim-friends-persona-lists-frozen", () => {
  test("sim-friends-persona-lists-frozen", () => {
    expect(Object.isFrozen(FRIEND_ACTIVITIES)).toBe(true); expect(Object.isFrozen(ACTIVITY_IDS)).toBe(true); expect(Object.isFrozen(ADVERSARY_KINDS)).toBe(true); expect(Object.isFrozen(FRIENDS_DEFAULTS)).toBe(true); expect(Object.isFrozen(FRIENDS_WORLD_DATE)).toBe(true);
    expect(FRIEND_ACTIVITIES.length).toBeGreaterThan(0);
  });
});
