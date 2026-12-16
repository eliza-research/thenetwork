import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pharmacist gig starts intake like other named roles", () => {
  expect(isGigCommand("need a pharmacist in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need 2 pharmacists in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need two pharmacists in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("Do you need a pharmacist?")).toBe(false);
});

test("a stated count of pharmacists reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 pharmacists in Brooklyn, $60/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two pharmacists in Brooklyn, $60/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a pharmacist in Brooklyn, $60/hr").slots).toBeUndefined();
});

test("a refused pharmacist count is not slots and a lookalike does not count", () => {
  expect(parseGigPosting("post a gig: need a pharmacist, not 2 pharmacists, $60/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 pharmacistsx in Brooklyn, $60/hr").slots).toBeUndefined();
});
