import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a quenaist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a quenaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 quenaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two quenaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("quenaist starts a gig, and a refused quenaist does not supply category or count", () => {
  expect(isGigCommand("need a quenaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 quenaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a quenaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no quenaists needed").category).toBeUndefined();
});

test("a quenaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a quenaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
