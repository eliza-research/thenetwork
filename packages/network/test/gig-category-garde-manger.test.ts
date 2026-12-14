import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a garde manger gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need a garde manger in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 garde mangers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("garde manger lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a garde mangerx in Brooklyn, $50/hr").category).toBeUndefined();
});
