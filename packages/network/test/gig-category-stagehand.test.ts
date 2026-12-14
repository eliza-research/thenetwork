import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a stagehand gig reads as event_staff like a bartender or coat check gig", () => {
  expect(parseGigPosting("post a gig: need a stagehand in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 stagehands in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a stage hand in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 stage hands in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare stage, a bare hand, or a stagehand lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a stage in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hand in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stagehandx in Brooklyn, $50/hr").category).toBeUndefined();
});
