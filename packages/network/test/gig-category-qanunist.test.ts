import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a qanunist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a qanunist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted qanunists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 qanunists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two qanunists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a qanunist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a qanunist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 qanunists in Brooklyn")).toBe(true);
});

test("a refused qanunist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 qanunists, not 5 qanunists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a qanunist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a qanunistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a qanunistx in Brooklyn")).toBe(false);
});
