import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a dishwasher gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need a dishwasher in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 dishwashers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare partial word does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a dish in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a washer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dishwasherx in Brooklyn, $50/hr").category).toBeUndefined();
});
