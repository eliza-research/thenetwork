import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

// spec/careerGig.md, "Every gig states a paid rate within unit bounds and a valid slot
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
  expect(parseGigPosting("post a gig: one hundred and two helpers in Brooklyn, $30/hr").slots).toBe(102);
  expect(parseGigPosting("post a gig: zero slots in Brooklyn, $30/hr").slots).toBe(0);
});

test("digit gig slot counts and no stated count are unchanged", () => {
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("spelled mover counts reach the same gig intake as numeric counts", () => {
  const words = "need two movers in Brooklyn, $50/hr";
  expect(isGigCommand(words)).toBe(true);
  expect(parseGigPosting(words)).toEqual(parseGigPosting("need 2 movers in Brooklyn, $50/hr"));
  expect(isGigCommand("Do you need two movers?")).toBe(false);
  expect(parseGigPosting("post a gig in Brooklyn,2 slots, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig in Brooklyn, 2.5 slots, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig in Brooklyn, 2,5 slots, $50/hr").slots).toBeUndefined();
});

test("dozen counts preserve the whole gig quantity", () => {
  expect(parseGigPosting("need 1.5 dozen movers in Brooklyn").slots).toBe(18);
  expect(parseGigPosting("need two and a half dozen movers in Brooklyn").slots).toBe(30);
  expect(parseGigPosting("need 2-3 dozen movers in Brooklyn").slots).toBe(0);
  expect(parseGigPosting("need -2 dozen movers in Brooklyn").slots).toBe(0);
  expect(parseGigPosting("need a couple dozen movers in Brooklyn").slots).toBe(24);
  expect(parseGigPosting("need several dozen movers in Brooklyn").slots).toBeUndefined();
});
