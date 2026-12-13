import { describe, expect, test } from "vitest";
import { resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";
describe("resolveDesireLane spelling", () => {
  test("padded and capitalised lane inputs read canonical", () => {
    expect(resolveDesireLane({ desireId: " Ideal Friends " })).toBe("ideal_friends");
    expect(resolveDesireLane({ category: " Romance " })).toBe("soulmate_dating");
    expect(resolveDesireLane({ objective: "help at the food-pantry" })).toBe("community_volunteers");
  });
});
