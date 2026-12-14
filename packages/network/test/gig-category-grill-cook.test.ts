import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a grill cook gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a grill cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 grill cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("grill cook lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a grill cookx in Brooklyn, $50/hr").category).toBeUndefined();
});
