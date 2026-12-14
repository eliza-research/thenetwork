import { describe, expect, test } from "vitest";
import { DEFAULT_FRIENDSHIP_POLICY, FRIENDSHIP_PLANS, FRIENDSHIP_UNIVERSAL } from "../src/packs/friendship/planner.ts";

describe("friendship plans/policy/universal", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FRIENDSHIP_PLANS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_FRIENDSHIP_POLICY)).toBe(true);
    expect(Object.isFrozen(FRIENDSHIP_UNIVERSAL)).toBe(true);
  });
});
