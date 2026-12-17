import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gitternist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a gitternist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gitternists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two gitternists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("gitternist starts a gig, and a refused gitternist does not supply category or count", () => {
  expect(isGigCommand("need a gitternist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gitternists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a gitternist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no gitternists needed").category).toBeUndefined();
});

test("a gitternist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gitternistx in Brooklyn, $50/hr").category).toBeUndefined();
});
