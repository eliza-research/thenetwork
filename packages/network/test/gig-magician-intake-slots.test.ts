import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a magician gig starts intake like a photographer gig", () => {
  expect(isGigCommand("need a magician in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance magician in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a magician in Brooklyn, $50/hr").title).toBe("magician");
  expect(isGigCommand("Do you need a magician?")).toBe(false);
});

test("a stated count of magicians reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 magicians in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 magicians in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two magicians in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 photographers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a magician lookalike does not start intake or count as slots", () => {
  expect(isGigCommand("need a magicianx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 magicianx in Brooklyn, $50/hr").slots).toBeUndefined();
});
