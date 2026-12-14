import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a coat checker gig reads as event_staff like coat check or a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a coat checker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 coat checkers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a coat-checker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need coat check in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare checker or coat does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a checker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coat in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coat checkerx in Brooklyn, $50/hr").category).toBeUndefined();
});
