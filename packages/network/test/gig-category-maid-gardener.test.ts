import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A maid or gardener is household labor, the sibling of the
// already-read handyman/mover roles; with no category hint the draft
// carried no category and the poster was asked for a category they
// already stated.
test("a maid or gardener gig reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a maid in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 maids in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 gardeners in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});
