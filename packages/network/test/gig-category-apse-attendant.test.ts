import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an apse attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need an apse attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 apse attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("apse attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an apse attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
