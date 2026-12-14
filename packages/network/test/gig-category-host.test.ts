import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a host gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a host in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 hosts in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("host lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a hostx in Brooklyn, $50/hr").category).toBeUndefined();
});
