import { describe, expect, test } from "vitest";
import { ACTIVITIES, activityById } from "../src/packs/network/activities.ts";

describe("network activities", () => {
  test("cannot be mutated through the export", () => {
    expect(ACTIVITIES.length).toBeGreaterThan(0);
    expect(activityById.get(ACTIVITIES[0].id)).toBe(ACTIVITIES[0]);
    expect(Object.isFrozen(ACTIVITIES)).toBe(true);
    expect(Object.isFrozen(ACTIVITIES[0])).toBe(true);
    expect(() => (ACTIVITIES as unknown[]).push({})).toThrow(TypeError);
    expect(() => (activityById as Map<string, unknown>).clear()).toThrow(TypeError);
  });
});
