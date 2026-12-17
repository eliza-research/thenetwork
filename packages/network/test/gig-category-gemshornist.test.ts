import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gemshornist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a gemshornist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gemshornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two gemshornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("gemshornist starts a gig, and a refused gemshornist does not supply category or count", () => {
  expect(isGigCommand("need a gemshornist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gemshornists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a gemshornist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no gemshornists needed").category).toBeUndefined();
});

test("a gemshornist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gemshornistx in Brooklyn, $50/hr").category).toBeUndefined();
});
