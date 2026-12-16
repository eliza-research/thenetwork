import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a coordinated refused gig role list saves none of its counts as slots", () => {
  expect(parseGigPosting("need a photographer in Brooklyn, no 2 movers or 3 bartenders, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("need a photographer in Brooklyn, not looking for 2 movers or 3 bartenders or 4 tutors, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("need a photographer in Brooklyn, without 2 movers and 3 bartenders, $50/hr").slots).toBeUndefined();
});

test("a stated gig role count is unchanged", () => {
  expect(parseGigPosting("need 2 movers or 3 bartenders in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a photographer in Brooklyn, no movers, 3 bartenders wanted, $50/hr").slots).toBe(3);
  expect(parseGigPosting("need a photographer in Brooklyn, no 2 movers, $50/hr").slots).toBeUndefined();
});
