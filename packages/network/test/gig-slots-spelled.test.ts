import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// spec/peonGig.md, "Every gig states a paid rate within unit bounds and a valid slot
// count": a stated slot count is recorded as stated, so a spelled count must read
// whole (like job openings) instead of being dropped to the one-slot default.
test("spelled gig slot counts read whole", () => {
  expect(parseGigPosting("post a gig: need two movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: three spots for bartenders, $40/hr in Brooklyn").slots).toBe(3);
  expect(parseGigPosting("post a gig: twenty helpers for an event in Brooklyn, $30/hr").slots).toBe(20);
  expect(parseGigPosting("post a gig: need one helper in Brooklyn, $30/hr").slots).toBe(1);
});

test("a spelled gig slot count over the cap is recorded as stated, not truncated", () => {
  expect(parseGigPosting("post a gig: twenty-one helpers in Brooklyn, $30/hr").slots).toBe(21);
  expect(parseGigPosting("post a gig: twenty one helpers in Brooklyn, $30/hr").slots).toBe(21);
});

test("digit gig slot counts and no stated count are unchanged", () => {
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").slots).toBeUndefined();
});
