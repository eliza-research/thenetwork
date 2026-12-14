import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a steward gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a steward in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 stewards in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("steward lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a stewardx in Brooklyn, $50/hr").category).toBeUndefined();
});
