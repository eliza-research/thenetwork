import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a neyist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a neyist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted neyists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 neyists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two neyists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a neyist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a neyist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 neyists in Brooklyn")).toBe(true);
});

test("a refused neyist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 neyists, not 5 neyists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a neyist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a neyistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a neyistx in Brooklyn")).toBe(false);
});
