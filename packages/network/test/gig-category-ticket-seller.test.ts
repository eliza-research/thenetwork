import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a ticket seller gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a ticket seller in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 ticket sellers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("ticket seller lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a ticket sellerx in Brooklyn, $50/hr").category).toBeUndefined();
});
