import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a pier attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a pier attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pier attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("pier attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a pier attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
