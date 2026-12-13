import { describe, expect, test } from "vitest";
import { UNKNOWN_DATE_STANDING, UNRATED_PREDICTIVE_DATE_STANDING } from "../src/packs/dating/standing.ts";

describe("date standing freeze", () => {
  test("both fallback standings are frozen", () => {
    expect(Object.isFrozen(UNKNOWN_DATE_STANDING)).toBe(true);
    expect(Object.isFrozen(UNRATED_PREDICTIVE_DATE_STANDING)).toBe(true);
    expect(() => (UNKNOWN_DATE_STANDING as { standing: number }).standing = 999).toThrow();
    expect(UNRATED_PREDICTIVE_DATE_STANDING.uncertainty).toBe(10);
  });
});
