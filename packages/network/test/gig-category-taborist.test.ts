import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a taborist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a taborist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 taborists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two taborists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("taborist starts a gig, and a refused taborist does not supply category or count", () => {
  expect(isGigCommand("need a taborist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 taborists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a taborist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no taborists needed").category).toBeUndefined();
});

test("a taborist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a taboristx in Brooklyn, $50/hr").category).toBeUndefined();
});
