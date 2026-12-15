import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a costermonger gig reads as event_staff like a caterer or server gig", () => {
  expect(parseGigPosting("post a gig: need a costermonger in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 costermongers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare monger or a costermonger lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a monger in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a costermongerx in Brooklyn, $50/hr").category).toBeUndefined();
});
