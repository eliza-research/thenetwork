import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a box office attendant gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a box office attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 box office attendants in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("box office attendant lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a box office attendantx in Brooklyn, $50/hr").category).toBeUndefined();
});
