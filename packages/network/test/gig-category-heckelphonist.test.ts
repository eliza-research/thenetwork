import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a heckelphonist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a heckelphonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 heckelphonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two heckelphonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("heckelphonist starts a gig, and a refused heckelphonist does not supply category or count", () => {
  expect(isGigCommand("need a heckelphonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 heckelphonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a heckelphonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no heckelphonists needed").category).toBeUndefined();
});

test("a heckelphonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a heckelphonistx in Brooklyn, $50/hr").category).toBeUndefined();
});
