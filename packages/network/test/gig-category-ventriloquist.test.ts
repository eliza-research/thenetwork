import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ventriloquist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a ventriloquist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ventriloquists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a ventriloquist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a ventriloquistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ventriloquism in Brooklyn, $50/hr").category).toBeUndefined();
});

test("ventriloquists count as gig slots and refused ventriloquists do not", () => {
  expect(parseGigPosting("post a gig: need 2 ventriloquists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ventriloquists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(gigSlotAnswer("2 ventriloquists")).toBe(2);
  expect(parseGigPosting("post a gig: need 2 tutors, not a ventriloquist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two ventriloquists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no ventriloquists needed").category).toBeUndefined();
});

test("asking for a ventriloquist starts a gig, a question does not", () => {
  expect(isGigCommand("need a ventriloquist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ventriloquists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ventriloquist?")).toBe(false);
  expect(isGigCommand("Do you need two ventriloquists?")).toBe(false);
});
