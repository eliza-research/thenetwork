import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a santurist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a santurist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted santurists set the slot count, spelled or numeric", () => {
  const numeric = parseGigPosting("post a gig: need 2 santurists in Brooklyn, $50/hr");
  expect(numeric.category).toBe("creative");
  expect(numeric.slots).toBe(2);
  expect(parseGigPosting("post a gig: need two santurists in Brooklyn, $50/hr").slots).toBe(2);
});

test("needing a santurist starts a gig, singular or counted", () => {
  expect(isGigCommand("need a santurist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 santurists in Brooklyn")).toBe(true);
});

test("a refused santurist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 santurists, not 5 santurists, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a santurist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a santuristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a santuristx in Brooklyn")).toBe(false);
});
