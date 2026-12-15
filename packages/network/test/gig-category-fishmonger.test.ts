import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a fishmonger gig reads as event_staff like a caterer or server gig", () => {
  expect(parseGigPosting("post a gig: need a fishmonger in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 fishmongers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a fishmonger lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a fishmongerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fishmongering in Brooklyn, $50/hr").category).toBeUndefined();
});
