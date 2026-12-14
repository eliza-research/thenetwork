import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a fry cook gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a fry cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 fry cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("fry cook lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a fry cookx in Brooklyn, $50/hr").category).toBeUndefined();
});
