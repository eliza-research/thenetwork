import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a clockmaker gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a clockmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 clockmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("bare clock or a clockmaker lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a clock in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a clockmakerx in Brooklyn, $50/hr").category).toBeUndefined();
});
