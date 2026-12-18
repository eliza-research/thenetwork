import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a piriist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a piriist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 piriists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two piriists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted piriist requests start a gig, refused ones do not supply category or count", () => {
  expect(isGigCommand("need 2 piriists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a piriist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no piriists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for three piriists").slots).toBeUndefined();
  expect(isGigCommand("Need 2 piriists?")).toBe(false);
});

test("a piri lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a piriistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
