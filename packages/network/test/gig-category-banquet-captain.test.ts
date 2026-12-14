import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a banquet captain gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need a banquet captain in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 banquet captains in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare captain or banquet does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a captain in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a banquet in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a banquet captainx in Brooklyn, $50/hr").category).toBeUndefined();
});
