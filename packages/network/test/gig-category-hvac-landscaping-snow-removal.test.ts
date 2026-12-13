import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an hvac, landscaping or snow removal gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need hvac in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an hvac tech in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need landscaping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a landscaper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 landscapers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow removal in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need snow in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a landscape in Brooklyn, $50/hr").category).toBeUndefined();
});
