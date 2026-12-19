import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a remodeler gig reads as labor_moving like a carpenter or roofer gig", () => {
  expect(parseGigPosting("post a gig: need a remodeler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 remodelers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a bare remodel or a remodeler lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a remodel in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a remodelerx in Brooklyn, $50/hr").category).toBeUndefined();
});
