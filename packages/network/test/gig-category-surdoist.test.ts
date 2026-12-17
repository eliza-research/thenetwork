import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a surdoist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a surdoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 surdoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two surdoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("surdoist starts a gig, and a refused surdoist does not supply category or count", () => {
  expect(isGigCommand("need a surdoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 surdoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a surdoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no surdoists needed").category).toBeUndefined();
});

test("a surdoist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a surdoistx in Brooklyn, $50/hr").category).toBeUndefined();
});
