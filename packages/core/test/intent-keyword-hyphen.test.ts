import { describe, expect, test } from "vitest";
import { resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";
describe("resolveDesireLane hyphenated keywords", () => {
  test("hyphenated multi-word keywords match, fused words do not", () => {
    expect(resolveDesireLane({ objective: "food-pantry" })).toBe("community_volunteers");
    expect(resolveDesireLane({ objective: "food pantry" })).toBe("community_volunteers");
    expect(resolveDesireLane({ objective: "foodpantry" })).toBe("ideal_friends");
  });
});
