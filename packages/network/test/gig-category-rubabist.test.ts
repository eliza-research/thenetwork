import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a rubabist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a rubabist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted rubabists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 rubabists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two rubabists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a rubabist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a rubabist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 rubabists in Brooklyn")).toBe(true);
});

test("a refused rubabist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 rubabists, not 5 rubabists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a rubabist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a rubabistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a rubabistx in Brooklyn")).toBe(false);
});
