import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bombardeist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a bombardeist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bombardeists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bombardeists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("bombardeist starts a gig, and a refused bombardeist does not supply category or count", () => {
  expect(isGigCommand("need a bombardeist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bombardeists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bombardeist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bombardeists needed").category).toBeUndefined();
});

test("a bombardeist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bombardeistx in Brooklyn, $50/hr").category).toBeUndefined();
});
