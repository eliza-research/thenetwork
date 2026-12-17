import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an english hornist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need an english hornist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 english hornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two english hornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("english hornist starts a gig, and a refused english hornist does not supply category or count", () => {
  expect(isGigCommand("need an english hornist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 english hornists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an english hornist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no english hornists needed").category).toBeUndefined();
});

test("an english hornist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an english hornistx in Brooklyn, $50/hr").category).toBeUndefined();
});
