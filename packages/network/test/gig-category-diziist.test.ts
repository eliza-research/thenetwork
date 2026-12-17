import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a diziist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a diziist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 diziists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two diziists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("diziist starts a gig, and a refused diziist does not supply category or count", () => {
  expect(isGigCommand("need a diziist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 diziists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a diziist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no diziists needed").category).toBeUndefined();
});

test("a diziist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a diziistx in Brooklyn, $50/hr").category).toBeUndefined();
});
