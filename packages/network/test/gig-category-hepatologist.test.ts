import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a hepatologist gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a hepatologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted hepatologist forms carry slots", () => {
  const two = parseGigPosting("post a gig: need 2 hepatologists in Brooklyn, $50/hr");
  expect(two.category).toBe("labor_moving");
  expect(two.slots).toBe(2);
  const worded = parseGigPosting("post a gig: need two hepatologists in Brooklyn, $50/hr");
  expect(worded.category).toBe("labor_moving");
  expect(worded.slots).toBe(2);
});

test("a hepatologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a hepatologistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hepatology in Brooklyn, $50/hr").category).toBeUndefined();
});
