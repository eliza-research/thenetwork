import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig slot range does not invent its upper end as the slot count", () => {
  expect(parseGigPosting("post a gig: need 2-3 movers in Brooklyn, $50/hr").slots).toBe(0);
  expect(parseGigPosting("post a gig: need 2–3 movers in Brooklyn, $50/hr").slots).toBe(0);
  expect(parseGigPosting("post a gig: need two to three movers in Brooklyn, $50/hr").slots).toBe(0);
  expect(parseGigPosting("post a gig: need between 2 and 3 movers in Brooklyn, $50/hr").slots).toBe(0);
  expect(parseGigPosting("post a gig: need movers in Brooklyn, 2-3 slots, $50/hr").slots).toBe(0);
});

test("an exact gig slot count and no stated count are unchanged", () => {
  expect(parseGigPosting("post a gig: need 3 movers in Brooklyn, $50/hr").slots).toBe(3);
  expect(parseGigPosting("post a gig: need three movers in Brooklyn, $50/hr").slots).toBe(3);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").slots).toBeUndefined();
});
