import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dafist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a dafist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted dafists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 dafists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two dafists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a dafist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a dafist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 dafists in Brooklyn")).toBe(true);
});

test("a refused dafist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 dafists, not 5 dafists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a dafist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a dafistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a dafistx in Brooklyn")).toBe(false);
});
