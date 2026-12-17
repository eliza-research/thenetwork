import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a contrabassist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a contrabassist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 contrabassists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two contrabassists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("contrabassist starts a gig and a refused contrabassist does not supply category or slots", () => {
  expect(isGigCommand("need a contrabassist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two contrabassists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a contrabassist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no contrabassists needed").category).toBeUndefined();
});

test("a contrabass or a contrabassist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a contrabass in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a contrabassistx in Brooklyn, $50/hr").category).toBeUndefined();
});
