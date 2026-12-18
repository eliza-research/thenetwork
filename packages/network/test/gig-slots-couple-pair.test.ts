import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting } from "../src/gigs.ts";

// "A couple dozen" already reads as 24 slots (couple = 2, via readOpeningCount), but
// "a couple of movers" stated no count at all and fell back to the one-slot default.
test("a couple or pair of a gig role reads as two slots", () => {
  expect(parseGigPosting("post a gig: need a couple of movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a pair of bartenders in Brooklyn, $40/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a couple of helpers for an event in Brooklyn, $30/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: a couple of spots for photographers in Brooklyn, $75/hr").slots).toBe(2);
});

test("a couple/pair count reaches the same gig intake as a numeric count", () => {
  expect(isGigCommand("need a couple of movers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a couple of movers in Brooklyn, $50/hr"))
    .toEqual(parseGigPosting("need 2 movers in Brooklyn, $50/hr"));
  expect(isGigCommand("Do you need a couple of movers?")).toBe(false);
  expect(gigSlotAnswer("a couple")).toBe(2);
  expect(gigSlotAnswer("a pair")).toBe(2);
});

test("vague or non-slot couple/pair phrasing states no count", () => {
  expect(parseGigPosting("post a gig: need a mover for a couple of hours in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need several movers in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: not a couple of movers, need one mover in Brooklyn, $50/hr").slots).toBe(1);
});
