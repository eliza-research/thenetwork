import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a counter clerk gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a counter clerk in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 counter clerks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("counter clerk lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a counter clerkx in Brooklyn, $50/hr").category).toBeUndefined();
});
