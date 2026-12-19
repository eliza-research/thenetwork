import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a thavilist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a thavilist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 thavilists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 thavilist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two thavilists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a thavilist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no thavilists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two thavilists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a counted thavilist request starts a gig, a question does not", () => {
  expect(isGigCommand("need 2 thavilists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two thavilists?")).toBe(false);
});

test("a bare thavil or a thavilist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a thavil in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a thavilistx in Brooklyn, $50/hr").category).toBeUndefined();
});
