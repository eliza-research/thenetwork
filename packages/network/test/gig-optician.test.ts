import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("optician gig requests reach gig intake like sibling roles", () => {
  expect(isGigCommand("need an optician in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 opticians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two opticians in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 opticians in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two opticians in Brooklyn, $50/hr").slots).toBe(2);
});

test("an optician offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm an optician taking clients for fittings")?.side).toBe("offering");
});

test("optician questions are not gig commands", () => {
  expect(isGigCommand("Do you need two opticians?")).toBe(false);
});
