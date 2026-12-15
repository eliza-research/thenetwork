import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an orchard attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need an orchard attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 orchard attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("orchard attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an orchard attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
