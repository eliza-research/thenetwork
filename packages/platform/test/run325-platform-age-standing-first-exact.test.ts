import { describe, expect, test } from "vitest";
import { ageStandingOf } from "../src/pg-store.ts";

describe("platform-age-standing-first-exact", () => {
  test("platform-age-standing-first-exact", () => {
    const standing = ageStandingOf({ id: null, floor_lowest_age: 17, floor_at: new Date(1000), floor_birth_lower: 100, floor_birth_upper: 200, floor_birth_youngest: 200, floor_birth_first_exact: true }); expect(standing.floor?.firstExact).toBe(true);
    expect(ageStandingOf({ id: null, floor_lowest_age: null }).floor).toBeUndefined();
  });
});
