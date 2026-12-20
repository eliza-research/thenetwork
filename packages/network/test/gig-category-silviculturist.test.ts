import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a silviculturist gig reads as labor_moving like an arborist or gardener gig", () => {
  expect(parseGigPosting("post a gig: need a silviculturist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 silviculturists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a silviculturist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a silviculturistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a silvicultur in Brooklyn, $50/hr").category).toBeUndefined();
});
