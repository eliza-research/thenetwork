import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a chef or cook gig reads as event staff like a caterer", () => {
  expect(parseGigPosting("post a gig: need a chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a private chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a line cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need cooking help in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a cookbook editor in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});
