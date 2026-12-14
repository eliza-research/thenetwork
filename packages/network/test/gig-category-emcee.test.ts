import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an emcee gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need an emcee in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 emcees in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a master of ceremonies in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare master or ceremony does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a master in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ceremony in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an emceex in Brooklyn, $50/hr").category).toBeUndefined();
});
