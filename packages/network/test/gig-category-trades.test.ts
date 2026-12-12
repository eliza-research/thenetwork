import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// Carpenter, electrician and plumber are already counted gig roles, and
// the sibling labor roles (mover, handyman, painter) read as
// labor_moving; with no category hint the draft carried no category and
// the poster was asked for a category they already stated.
test("a carpenter, electrician or plumber gig reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 carpenters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an electrician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a plumber in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 plumbers in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need plumbing supplies in Brooklyn, $50/hr").category).toBeUndefined();
});
