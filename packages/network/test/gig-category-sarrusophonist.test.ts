import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sarrusophonist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a sarrusophonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sarrusophonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two sarrusophonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("sarrusophonist starts a gig, and a refused sarrusophonist does not supply category or count", () => {
  expect(isGigCommand("need a sarrusophonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sarrusophonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a sarrusophonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no sarrusophonists needed").category).toBeUndefined();
});

test("a sarrusophonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sarrusophonistx in Brooklyn, $50/hr").category).toBeUndefined();
});
