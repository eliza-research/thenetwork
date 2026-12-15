import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stated count of florists reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 florists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two florists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 1 florist in Brooklyn, $50/hr").slots).toBe(1);
});

test("counted florist requests reach gig intake like counted mover requests", () => {
  expect(isGigCommand("need 2 florists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two florists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need 2 florists?")).toBe(false);
});

test("uncounted and lookalike florist mentions keep their existing reading", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 floristx in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: $75 florist in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: 2.5 florists in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 photographers in Brooklyn, $50/hr").slots).toBe(2);
});
