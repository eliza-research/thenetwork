import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sacristy attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a sacristy attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sacristy attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("sacristy attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a sacristy attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
