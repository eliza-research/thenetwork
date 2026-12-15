import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a victualler gig reads as event_staff like a bartender or caterer gig", () => {
  expect(parseGigPosting("post a gig: need a victualler in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 victuallers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a victualer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a victualler lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a victuallerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need victuals in Brooklyn, $50/hr").category).toBeUndefined();
});
