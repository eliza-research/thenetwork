import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sarodist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sarodist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted sarodists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 sarodists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two sarodists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a sarodist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a sarodist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 sarodists in Brooklyn")).toBe(true);
});

test("a refused sarodist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 sarodists, not 5 sarodists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a sarodist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sarodistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a sarodistx in Brooklyn")).toBe(false);
});
