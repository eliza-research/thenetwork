import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sackbutist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a sackbutist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sackbutists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two sackbutists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("sackbutist starts a gig, and a refused sackbutist does not supply category or count", () => {
  expect(isGigCommand("need a sackbutist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sackbutists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a sackbutist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no sackbutists needed").category).toBeUndefined();
});

test("a sackbutist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sackbutistx in Brooklyn, $50/hr").category).toBeUndefined();
});
