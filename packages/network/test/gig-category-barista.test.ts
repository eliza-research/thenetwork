import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a barista gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a barista in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 baristas in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("barista lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a baristax in Brooklyn, $50/hr").category).toBeUndefined();
});
