import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a heliconist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a heliconist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 heliconists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two heliconists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("heliconist starts a gig, and a refused heliconist does not supply category or count", () => {
  expect(isGigCommand("need a heliconist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 heliconists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a heliconist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no heliconists needed").category).toBeUndefined();
});

test("a heliconist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a heliconistx in Brooklyn, $50/hr").category).toBeUndefined();
});
