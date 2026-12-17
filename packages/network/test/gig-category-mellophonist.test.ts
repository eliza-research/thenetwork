import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mellophonist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a mellophonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mellophonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two mellophonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("mellophonist starts a gig, and a refused mellophonist does not supply category or count", () => {
  expect(isGigCommand("need a mellophonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 mellophonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a mellophonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no mellophonists needed").category).toBeUndefined();
});

test("a mellophonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a mellophonistx in Brooklyn, $50/hr").category).toBeUndefined();
});
