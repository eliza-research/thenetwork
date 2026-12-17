import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dudukist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a dudukist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted dudukists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 dudukists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two dudukists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a dudukist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a dudukist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 dudukists in Brooklyn")).toBe(true);
});

test("a refused dudukist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 dudukists, not 5 dudukists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a dudukist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a dudukistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a dudukistx in Brooklyn")).toBe(false);
});
