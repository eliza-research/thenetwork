import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a rababist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a rababist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted rababists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 rababists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two rababists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a rababist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a rababist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 rababists in Brooklyn")).toBe(true);
});

test("a refused rababist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 rababists, not 5 rababists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a rababist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a rababistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a rababistx in Brooklyn")).toBe(false);
});
