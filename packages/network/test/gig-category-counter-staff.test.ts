import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a counter staff gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a counter staff in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 counter staff in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("counter staff lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a counter staffx in Brooklyn, $50/hr").category).toBeUndefined();
});
