import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a food runner gig reads as event_staff like a server or bartender gig", () => {
  expect(parseGigPosting("post a gig: need a food runner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 food runners in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare runner, a food delivery, or a food runner lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a runner in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need food delivered in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a food runnerx in Brooklyn, $50/hr").category).toBeUndefined();
});
