import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a contrabassoonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a contrabassoonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 contrabassoonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two contrabassoonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("contrabassoonist starts a gig and a refused contrabassoonist does not supply category or slots", () => {
  expect(isGigCommand("need a contrabassoonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two contrabassoonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a contrabassoonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no contrabassoonists needed").category).toBeUndefined();
});

test("a contrabassoon or a contrabassoonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a contrabassoon in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a contrabassoonistx in Brooklyn, $50/hr").category).toBeUndefined();
});
