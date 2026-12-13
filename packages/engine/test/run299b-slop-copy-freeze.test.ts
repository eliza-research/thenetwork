import { describe, expect, test } from "vitest";
import { SLOP_ASK_QUESTIONS, SLOP_FACET_PHRASE, SLOP_LANE_ACTIVITY } from "../src/packs/dating/copy.ts";

describe("slop copy freeze", () => {
  test("copy tables are frozen", () => {
    for (const table of [SLOP_FACET_PHRASE, SLOP_LANE_ACTIVITY, SLOP_ASK_QUESTIONS]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(() => (SLOP_ASK_QUESTIONS as { slop_zip: string }).slop_zip = "x").toThrow();
    expect(SLOP_LANE_ACTIVITY.romance).toBe("a first date");
  });
});
