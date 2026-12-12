import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A janitor or housekeeper is cleaning labor, the sibling of the
// already-read handyman/mover roles; with no category hint the draft
// carried no category and the poster was asked for a category they
// already stated.
test("a janitor or housekeeper gig reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a janitor in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 janitors in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a housekeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 housekeepers in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});
