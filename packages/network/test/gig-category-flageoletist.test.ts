import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a flageoletist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a flageoletist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 flageoletists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two flageoletists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("flageoletist starts a gig, and a refused flageoletist does not supply category or count", () => {
  expect(isGigCommand("need a flageoletist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 flageoletists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a flageoletist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no flageoletists needed").category).toBeUndefined();
});

test("a flageoletist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a flageoletistx in Brooklyn, $50/hr").category).toBeUndefined();
});
