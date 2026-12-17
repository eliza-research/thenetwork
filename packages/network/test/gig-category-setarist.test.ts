import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a setarist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a setarist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted setarists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 setarists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two setarists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a setarist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a setarist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 setarists in Brooklyn")).toBe(true);
});

test("a refused setarist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 setarists, not 5 setarists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a setarist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a setaristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a setaristx in Brooklyn")).toBe(false);
});
