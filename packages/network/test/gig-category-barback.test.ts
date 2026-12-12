import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a barback gig reads as event staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a barback in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 barbacks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});
