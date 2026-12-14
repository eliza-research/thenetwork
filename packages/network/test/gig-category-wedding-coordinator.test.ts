import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a wedding coordinator gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a wedding coordinator in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 wedding coordinators in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("wedding coordinator lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a wedding coordinatorx in Brooklyn, $50/hr").category).toBeUndefined();
});
