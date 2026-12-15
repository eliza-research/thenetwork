import { describe, expect, test } from "vitest";
import { resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";

describe("core-resolve-lane-category-case", () => {
  test("core-resolve-lane-category-case", () => {
    { expect(resolveDesireLane({ category: " Romance " })).toBe("soulmate_dating"); expect(resolveDesireLane({ appId: " PEON " as never })).toBe("money_work"); }
    { expect(resolveDesireLane({})).toBe("ideal_friends"); expect(resolveDesireLane({ category: "events" })).toBe("elite_serendipity"); }
    { expect(resolveDesireLane({ appId: "SLOP" as never, objective: "salary partner" })).toBe(resolveDesireLane({ appId: "slop", objective: "salary partner" })); }
  });
});
