import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fifeist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a fifeist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 fifeists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two fifeists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("fifeist starts a gig, and a refused fifeist does not supply category or count", () => {
  expect(isGigCommand("need a fifeist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 fifeists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a fifeist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no fifeists needed").category).toBeUndefined();
});

test("a fifeist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a fifeistx in Brooklyn, $50/hr").category).toBeUndefined();
});
