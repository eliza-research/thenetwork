import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a broiler cook gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a broiler cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 broiler cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("broiler cook lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a broiler cookx in Brooklyn, $50/hr").category).toBeUndefined();
});
