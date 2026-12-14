import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a busser or greeter gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need a busser in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bussers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a greeter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 greeters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a bare host, a greet verb, or a busser/greeter lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a host in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need someone to greet guests in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a busserx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a greeterx in Brooklyn, $50/hr").category).toBeUndefined();
});
