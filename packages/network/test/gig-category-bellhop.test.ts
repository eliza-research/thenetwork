import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a bellhop gig reads as event_staff like a coat check gig", () => {
  expect(parseGigPosting("post a gig: need a bellhop in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bellhops in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("bell alone does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a bell in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bellhopx in Brooklyn, $50/hr").category).toBeUndefined();
});
