import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a concierge gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a concierge in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 concierges in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("concierge lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a conciergex in Brooklyn, $50/hr").category).toBeUndefined();
});
