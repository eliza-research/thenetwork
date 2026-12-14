import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a produce clerk gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a produce clerk in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 produce clerks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("produce clerk lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a produce clerkx in Brooklyn, $50/hr").category).toBeUndefined();
});
