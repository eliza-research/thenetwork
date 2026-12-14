import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an event planner gig reads as event_staff like coat check", () => {
  expect(parseGigPosting("post a gig: need an event planner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 event planners in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("planner lookalikes do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need an event plannerx in Brooklyn, $50/hr").category).toBeUndefined();
});
