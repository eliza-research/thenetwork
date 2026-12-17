import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an erhuist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an erhuist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted erhuists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 erhuists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two erhuists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing an erhuist starts a gig, singular or counted", () => {
  expect(isGigCommand("need an erhuist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 erhuists in Brooklyn")).toBe(true);
});

test("a refused erhuist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 erhuists, not 5 erhuists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("an erhuist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an erhuistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an erhuistx in Brooklyn")).toBe(false);
});
