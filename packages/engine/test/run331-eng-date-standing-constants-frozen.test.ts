import { describe, expect, test } from "vitest";
import { UNKNOWN_DATE_STANDING, UNRATED_PREDICTIVE_DATE_STANDING } from "../src/packs/dating/standing.ts";

describe("eng-date-standing-constants-frozen", () => {
  test("eng-date-standing-constants-frozen", () => {
    expect(Object.isFrozen(UNKNOWN_DATE_STANDING)).toBe(true); expect(Object.isFrozen(UNRATED_PREDICTIVE_DATE_STANDING)).toBe(true);
    expect(UNRATED_PREDICTIVE_DATE_STANDING.uncertainty).toBe(10);
  });
});
