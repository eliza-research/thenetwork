import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dulcianist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a dulcianist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 dulcianists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two dulcianists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a bare dulcianist request starts a gig and a refused one does not count", () => {
  expect(isGigCommand("need a dulcianist in Brooklyn")).toBe(true);
  expect(parseGigPosting("post a gig: not two dulcianists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a dulcianist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a dulcianistx in Brooklyn, $50/hr").category).toBeUndefined();
});
