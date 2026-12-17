import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a konghouist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a konghouist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 konghouists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two konghouists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("konghouist starts a gig, and a refused konghouist does not supply category or count", () => {
  expect(isGigCommand("need a konghouist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 konghouists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a konghouist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no konghouists needed").category).toBeUndefined();
});

test("a konghouist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a konghouistx in Brooklyn, $50/hr").category).toBeUndefined();
});
