import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a poulterer gig reads as event_staff like a caterer or server gig", () => {
  expect(parseGigPosting("post a gig: need a poulterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 poulterers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a poulterer lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a poultererx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need poultry in Brooklyn, $50/hr").category).toBeUndefined();
});
