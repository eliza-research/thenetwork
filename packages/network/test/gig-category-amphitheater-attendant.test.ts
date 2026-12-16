import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an amphitheater attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need an amphitheater attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 amphitheater attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("amphitheater attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an amphitheater attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
