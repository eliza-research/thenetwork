import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a valet gig reads as event_staff like a bartender or coat check gig", () => {
  expect(parseGigPosting("post a gig: need a valet in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 valets in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check staff in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("lookalikes and a bare parking mention stay unread", () => {
  expect(parseGigPosting("post a gig: need a valetx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need parking in Brooklyn, $50/hr").category).toBeUndefined();
});
