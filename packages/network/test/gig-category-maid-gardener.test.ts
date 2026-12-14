import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gardener gig reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 gardeners in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});
