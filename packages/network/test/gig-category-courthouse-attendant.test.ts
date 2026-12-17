import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a courthouse attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a courthouse attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 courthouse attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("courthouse attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a courthouse attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
