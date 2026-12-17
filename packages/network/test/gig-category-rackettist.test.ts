import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a rackettist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a rackettist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 rackettists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two rackettists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("rackettist starts a gig, and a refused rackettist does not supply category or count", () => {
  expect(isGigCommand("need a rackettist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 rackettists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a rackettist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no rackettists needed").category).toBeUndefined();
});

test("a rackettist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a rackettistx in Brooklyn, $50/hr").category).toBeUndefined();
});
