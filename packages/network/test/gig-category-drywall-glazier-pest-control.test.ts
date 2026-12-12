import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a drywall, glazier, pest control or exterminator gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need drywall in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a glazier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 glaziers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need pest control in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 exterminators in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a pest in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need glazing in Brooklyn, $50/hr").category).toBeUndefined();
});
