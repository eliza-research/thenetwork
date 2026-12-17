import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tarkaist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a tarkaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tarkaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tarkaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("tarkaist starts a gig, and a refused tarkaist does not supply category or count", () => {
  expect(isGigCommand("need a tarkaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tarkaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a tarkaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no tarkaists needed").category).toBeUndefined();
});

test("a tarkaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tarkaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
