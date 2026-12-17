import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tombakist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a tombakist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted tombakists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 tombakists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two tombakists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a tombakist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a tombakist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 tombakists in Brooklyn")).toBe(true);
});

test("a refused tombakist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 tombakists, not 5 tombakists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a tombakist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tombakistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tombakistx in Brooklyn")).toBe(false);
});
