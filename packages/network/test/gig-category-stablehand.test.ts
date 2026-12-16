import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stablehand gig reads as labor_moving, in every spelling", () => {
  expect(parseGigPosting("post a gig: need a stablehand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a stable hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a stable-hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  const counted = parseGigPosting("post a gig: need 2 stablehands in Brooklyn, $50/hr");
  expect(counted.category).toBe("labor_moving");
  expect(counted.slots).toBe(2);
  const countedSpaced = parseGigPosting("post a gig: need 3 stable hands in Brooklyn, $50/hr");
  expect(countedSpaced.category).toBe("labor_moving");
  expect(countedSpaced.slots).toBe(3);
});

test("needing a stablehand starts a gig, singular and counted", () => {
  expect(isGigCommand("need a stablehand in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for a stable hand in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 stablehands in Brooklyn")).toBe(true);
  expect(isGigCommand("need two stable hands in Brooklyn")).toBe(true);
});

test("stable alone or a stablehand lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a stable in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stablehandx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need unstable hands in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a stable in Brooklyn")).toBe(false);
});
