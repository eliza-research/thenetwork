import { describe, expect, test } from "vitest";
import { LANE_ACTIVITY, PEON_ASK_QUESTIONS } from "../src/packs/business/copy.ts";

describe("peon copy freeze", () => {
  test("copy tables are frozen", () => {
    expect(Object.isFrozen(LANE_ACTIVITY)).toBe(true);
    expect(Object.isFrozen(PEON_ASK_QUESTIONS)).toBe(true);
    expect(() => (PEON_ASK_QUESTIONS as { few_facets: string }).few_facets = "x").toThrow();
    expect(LANE_ACTIVITY.professional).toBe("a role that fits what you asked for");
  });
});
