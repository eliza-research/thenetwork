import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A bouncer or doorman is door staff for an event, the sibling of the
// already-read bartender/server/coat-check roles; with no category hint
// the draft carried no category and the poster was asked for a category
// they already stated.
test("a bouncer gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a bouncer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bouncers in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a doorman or doorwoman gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a doorman in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 doormen in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a doorwoman in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a door in Brooklyn, $50/hr").category).toBeUndefined();
});
