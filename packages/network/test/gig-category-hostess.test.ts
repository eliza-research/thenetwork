import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a hostess gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 hostesses in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare host or a hostess lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a host in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hostessx in Brooklyn, $50/hr").category).toBeUndefined();
});
