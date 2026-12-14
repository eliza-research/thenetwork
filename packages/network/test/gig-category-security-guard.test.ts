import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a security guard gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a security guard in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 security guards in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a security-guard in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need security in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a guard in Brooklyn, $50/hr").category).toBeUndefined();
});
